# 赛前决策树 HTML 可视化（plan-tree-viewer）

把 `packages/gi-agent/output/` 下的**赛前决策树**渲染成人类可读的网页——
覆盖两种 schema 形态（**GamePlanV1** 的阶段闸 + 全局链，**GamePlanV2** 的意图网 + 全局链）、
四种产物布局（锦标赛 `portfolios` / 规范树源 `plans` / 实验 run `battles` /
**裸树形态**——树散在 `control/run1/`、`loop/<模型>/gen<N>/` 这类目录里、全树没有 `plans/`，
由**内容探针**发现，见 §2.4），
用于回答五个问题：

1. 「这棵树在说什么」——机器字段 → 人话（含卡面缩略图与元素骰图标）；
2. 「这一代改了什么」——**从 r1 起自动对比上一代**，规则链 / 开局 / **意图网**分头列账；
3. 「哪条规则真的在跑」——battles run 目录的 `perRuleHits` 贴回每张规则卡，
   外加实战战绩 / 覆盖率 / 兜底率；
4. 「两种形态差在哪」——V1 ↔ V2 并排对比，右窗格顶部按同一套口径给出完整差异；
5. 「脚本在实战里推进了多少、让位了多少」——骨架 v3（`intents[].script`，option sequences
   的 P1/P2 形态）与 trace 事件账（`advance` / `restart` / `step_miss` / `checkpoint_fail` 两策略），
   落在树详情页 `③a 脚本台账` 章节（DOM 锚点 `#script-ledger`，见下文「脚本台账（option sequences · P1/P2）」），
   并同步到意图卡的 `SCRIPT` 步序列、意图网节点徽章与树头徽章。

> 前四问覆盖两种既有 schema 形态；**第 5 问对应骨架 v3**——脚本挂在 `intents[]` 上，
> 是一条「按步推进的次序线」，静态面来自计划正文、实战读数来自 `plan_trace.json`。
> 没有脚本面的树（V1 / V2 老产物）整节不渲染，**不占位、不报 0**。

另外并排展示 `pattern-stats.ts` 的**冗余模式统计**（跨 scope 复制 / 克隆家族 / id 冗余 /
零信息骰子闸 / mulligan 空键 / reason 体量）与代际 delta——用来验证压缩提示词是否生效。

纯静态：三个文件（`index.html` / `viewer.css` / `viewer.js`）零依赖、零 CDN、
离线可用；浏览器在运行时按需 `fetch` 被点开那一棵树的 plan JSON 原文，
所以新增产物后只需重跑一次索引脚本，不必重新打包前端。统计数字全部来自
build 期产物（manifest 里的 `tree.stats`），前端只做取值与阈值判断，不跑判据。

## 脚本台账（option sequences · P1/P2）

**为什么需要。** 管线已升级到**骨架 v3**（`output/option-seq-stacked2-20260930/REPORT.md`）：
计划可以在意图上挂一条**脚本**（`intents[].script`）逐步推进——每步带 `checkpoint`
（含**骰费可用性闸** `dice.<元素>+omni >= N`）、`then`（v3 改用 `skill_type`，
pin 回 `skill_def_id` 一律视为 re-pinning 信号）、`on_step_miss` / `on_checkpoint_fail`，
以及 `after_exhausted: "restart"`（游标归零重跑）。**这些在本查看器里此前完全不可见**：
既不显示 `intents[].script`，也**从不读 `plan_trace.json`**——「脚本在实战里推进了几步、
在哪儿让位」只能去翻 REPORT。本节把这本账摊到页面上。

**数据来源**（同一份内容的两个视图；形状的唯一约定见 `script-ledger.contract.md`）：

| 层 | 位置 | 形状 |
|---|---|---|
| 产物文件 | `output/_viewer/script-ledger.json` | `PlanTreeScriptLedgerV1`：`source`（`manifest` / `manifestGeneratedAt` / `root` / `judgement` 判据指纹 / `judgementFiles` / `trees`·`computed`·`reused`·`skipped`·`failed`·`traces` 计数）+ `trees[<tree.key>]`（`relPath` / `planId` / `mtimeMs` / `size` / `traceSig` / `compact`，或 `error`——**有 `error` 时无 `compact`**） |
| 索引摘要 | `manifest.json` 的 `datasets[].trees[].scriptLedger` | `CompactScriptLedger`（只放摘要与计数，不进步骤正文；`manifest.scriptLedger` 另落一份总账：`{version, generatedAt, ok, error, judgement, trees, failed, computed, reused, skipped, traces, file}`） |

- **只增可选键**：老读侧按「**无此键**」降级，**不得按「空 = 无脚本」降级**；
  无脚本面的树**不写** `scriptLedger` 键（而不是写 `declared:false`）。所以
  「读不到台账」的意思是「该产物产出时还没有这个通道」，不是「这棵树声明了脚本但一条都没有」。
- `manifest.scriptLedger.ok = error === null && failed === 0`——**不是**「至少有一棵脚本树」：
  整个语料没有脚本面是合法情形，此时 `trees = 0` / `ok = true`；`--no-ledger` 与桥接失败
  都落 `ok = false` + `error`，页面按「台账不可用」展示，且 serve **不再反复重试**。
- **无脚本面的树不读盘**：`build-manifest.mjs` 的 `summarize()` 落
  `summary.counts.scriptSteps` / `counts.scriptIntents`（`0` = 确定没有脚本面），桥接据此
  `skipped`（不读 plan、不读 trace）。全库有 17 万份 `plan_trace.json`，只有脚本面才读；
  本仓实测：**1319 棵树里 14 棵有脚本面**（`skipped 1305` / `reused 14` / `failed 0`），
  只读 **112** 份 trace。
- 判据指纹 `source.judgement` = sha256(`JUDGEMENT_FILES` 的源码) 前 12 位；serve 侧的
  `LEDGER_JUDGEMENT_FILES` 与桥接的 `JUDGEMENT_FILES` **逐字一致（7 个）**——不一致会出现
  「指纹说没变、mtime 说变了」的漂移。**别把指纹值抄进文档**（随源码变）。
- 契约 §1 里那个可选的 `full` 键**实现不落**（compact 本身已不截断）。
- 策略拆分（`checkpointFailFrozen` / `checkpointFailSkip`）与三个比率的口径**唯一来源是契约 §3**
  （`mesh-stats.ts` 只给事件桶，不替读侧拆策略）。

**三个比率的口径**（逐字，不得自创；记 `E = events`）：

| 读数 | 公式 |
|---|---|
| `stepMissRate` | `stepMiss / E` |
| `yieldRate`（让位总量%） | `(stepMiss + checkpointFailFrozen) / E` |
| `advanceRestartRate`（推进量%） | `(advance + restart) / E` |

- `events = Σ|entry.script.events[]|`（**缺 `events[]` 的条目计 1**）；`events === 0` ⇒
  三个比率一律 **n/a**（`null`，**不报 0**）。
- `checkpointFailSkip` **不计让位**（设计内滑动：payoff 闸没满 ⇒ 同拍滑到充能步）。
- `exhausted` / `abort` **照实计数**，但不进上面三个比率。

**事件含义**（词表 `ScriptEventV2` = `advance / step_miss / checkpoint_fail / abort / exhausted /
restart`，唯一来源 `src/runtime/plan-oneshot/game-plan-v2.ts`）：

| 事件 | 含义 |
|---|---|
| `advance` | **真消费了一步**（这一步的动作真的打出去了） |
| `step_miss` | 步零匹配（`then` 一个候选都没匹配上） |
| `checkpoint_fail` | 门槛未过；按 policy 分两条路（下） |
| `restart` | 游标越过末步后复位重跑（`after_exhausted: "restart"`），**不是结束** |
| `exhausted` | 游标越过末步且不再重跑（交回局部链） |

- `checkpoint_fail` 的两个策略：**`skip-step` = 同拍滑到下一步、不计让位**；
  **`fallback-to-rules` = 游标冻结、交回规则链、计让位**。
- `restart` 与 `exhausted` **互斥**：游标越过末步那一拍**只落一个**事件
  （`after_exhausted: "restart"` ⇒ 落 `restart`；默认 `fallback-to-rules` ⇒ 落 `exhausted`）。

**示例读数**（REPORT.md §3；`option-seq-stacked2-20260930` 全批 270 entries / 439 events）：

| 臂 | 让位总量% | 推进量% | step_miss% |
|---|---:|---:|---:|
| **stacked2**（本批，骨架 v3 + 通道同向） | **48.1%** | **13.2%** | **3.4%** |
| stacked1（上一批叠加臂 = 参照实现） | 72.2% | 12.8% | 58.9% |
| 骨架 v2（`option-seq-skeleton-20260930`，pinned 候选） | 76.4% | 12.9% | — |

同一份 REPORT 的口径解释：48.1% 里 196/439 = **44.6pp 全部**是
`checkpoint_fail: fallback-to-rules`（骰费闸判定「这一刻付不起」），`step_miss` 只剩 3.4%；
推进量持平是因为 `restart`（v3 新事件，36 次）与 `advance`（53 → 22）相抵。
逐树对照（契约 §3 的回归锚点，`smoke.mjs` 必须复现）：d0 `106/201/2/12/0/9/83/95`、
d1 `83/83/19/0/1/1/62/0`、d7 `81/155/1/24/0/5/51/74`
（`entries/events/advance/restart/exhausted/stepMiss/cpfFrozen/cpfSkip`）。

跨臂的**机器可见证据**（`script-ledger.json` 全库现算，与 REPORT §2 的结论逐字一致）：
`pinnedSkillSteps` 在 stacked1 与骨架 v2 两臂都 **> 0**，而 **stacked2 全树为 0**——
这就是「通道同向 ⇒ 全树零 re-pinning」的读数形态（树头 `pinned 技能 k 步` 徽章只在
前两臂亮）。三条臂的比率现算也与 REPORT §3 的表一致（stacked2 `0.481 / 0.132`、
stacked1 `0.722 / 0.128`、骨架 v2 `0.764 / 0.129`）。

**怎么读（渲染面，契约 §5）**：

| 位置 | 看到什么 |
|---|---|
| **`③a 脚本台账` 章节**（树详情页，排在 `③ 意图网` 之后、`③b 阶段闸` 之前；DOM 锚点 `#script-ledger` + class `script-ledger` + `data-section="script-ledger"`） | ① 口径图例（4 行：让位总量% / 推进量% / 步零匹配% / 分母 `E`，逐字写 §3 的分子分母与「`E = 0 ⇒ n/a`」）→ ② 事件词表 + `checkpoint_fail` 两策略 + `after_exhausted` 两值的中文 chip → ③ **树级汇总 12 项**（脚本决策点 / 事件 E / 让位总量 / 推进量 / 步零匹配 / advance / restart / step_miss / cpf-frozen / cpf-skip / abort / exhausted）→ ④ **逐意图表 15 列**（意图 · 步 · 耗尽后 · entries · 事件 · advance · restart · step_miss · cpf-frozen · cpf-skip · abort · exhausted · 让位% · 推进% · 步零%）→ ⑤ **逐步匹配表 14 列**（意图 · 步 · id · 归因键 · 匹配 · then 零匹配 · 可用性 · 预览过滤 · 禁用 · 约束 · 恒真 · 骰闸 · then 形态 · 事件；**声明步全列、零匹配也列**，trace 里出现过但静态未声明的步序追加在后）→ ⑥ 静态告警区 |
| **意图卡** | `SCRIPT` 块，在 `ENTRY` 之后、`RULES` 之前（因为脚本整体前置到该意图的局部规则链**之前**）：`after_exhausted` chip + 告警 chip + 每步一行「步序 · `step.id` · IF checkpoint chips（骰闸单列一类配色）· THEN · 零匹配→策略 · 门槛未过→策略 · 步级匹配徽章 · 理由」。`step.id` **不参与归因键**（键用步序：`intent:<意图 id>:script:<k>`） |
| **意图网节点** | `脚本 N ↻`（`↻` = `after_exhausted: "restart"`）；tooltip 给步数与耗尽后行为 |
| **树头徽章** | `脚本 N 步/M 意图`；`循环复位 ×k`（warn）、`骰闸 k 步`、`pinned 技能 k 步`（bad）、`restart 无动作数闸 ×k`（bad，tooltip = validate #20d）、`让位总量 x%`（≥60 红 / ≥40 黄 / 否则绿）、`推进量 x%`。**没有 `tree.scriptLedger` 的树一个都不加**（缺数据 ≠ 0）；`tree.scriptLedgerError` 只加一个「台账桥接失败」badge |

**静态告警四个 code（封闭）**：`restart-no-horizon`（warn；validate #20d：
`after_exhausted:"restart"` 且 `intent.horizon.max == null`）、`pinned-skill`（warn；re-pinning 信号）、
`dice-gate`（info；N 个步带骰费可用性闸）、`tautological-checkpoint`（info；checkpoint 省略 / `[]`）。
③a 章节底部另有四个汇总 chip（`dice-gate k 步` / `restart k 意图` / `pinned-skill k 步` /
`restart-no-horizon k`）。

**降级有三层，各不相同**：

1. 索引里没有 `tree.scriptLedger` **且** plan 也没有 `intents[].script` ⇒ **整节不渲染**
   （老索引 / V1 树安全；`check-layout.mjs` 有一条降级场景专门钉住「不渲染空章节」）；
2. **只有静态面**（plan 有脚本、索引没接）⇒ 照常渲染，区首注明原因，实战列与三个比率显示
   **n/a**（不是 0）；原因行把「老索引缺键 / 本树桥接失败（`tree.scriptLedgerError`）/
   整条桥接没跑通（`manifest.scriptLedger.ok === false`，含 `--no-ledger`？）」分开说；
3. `manifest.scriptLedger.ok === false` ⇒ serve 不再反复重试，页面按「台账不可用」展示。

契约 §5.1 的 6 个冻结纯函数名**逐字未动**（`scriptLedgerOf` / `scriptRatesOf` / `scriptEventLabelCn` /
`scriptPolicyLabelCn` / `scriptStepChipsOf` / `scriptLedgerWarningsOf`）；另有 2 个**非冻结**导出
`scriptOf(intent)` / `scriptStepEventTextOf(events)`。

---

## 1. 快速开始

```bash
cd packages/gi-agent
node scripts/plan-tree-viewer/serve.mjs      # 起服务并自动打开浏览器
#   → http://127.0.0.1:4173/_viewer/
```

**就这一步。** 索引、冗余统计与脚本台账由服务端自动保鲜：产物变了（新的一代 / 新的卡组 /
新的数据集 / 重算的评分），**刷新页面就能看到，不需要手动跑任何索引命令**。

```bash
# 可选自检
node scripts/plan-tree-viewer/smoke.mjs         # 507 项：纯函数 + 布局解析 + 意图网 + 脚本台账 + L1 批次键覆盖（字段词表 / 顶层段 diff / trace 条目录像 / 反思产物）+ 牌组身份 + 索引/统计一致性 + 变动摘要对账 + 锚点旁档 + 测量读数（含 F10 尺度）+ **数据集发现的完整性不变量（§2.4/§6：内容探针 ↔ 人工台账逐字一致、两处命名探针逐目录一致）** + **身份轴不变量（§2.4 第二修：模型轴取本代产出模型、`gen<N>` 折进代际、`modelSplitKeys` 全库为空、对既有数据集零波及）** + CLI 交叉验证
node scripts/plan-tree-viewer/check-layout.mjs  # 30 场景 · 无头几何/行为量测（含 3 个脚本台账场景、3 个 L1 批次场景、1 个**裸树形态数据集**场景与 1 个**模型切片/`gen<N>` 代际**场景）
```

> **为什么必须起服务**：查看器运行时 `fetch` 本地 JSON，`file://` 会被浏览器
> CORS 拦掉。服务的根目录必须是 `output/`（脚本已默认如此），因为索引里的
> `relPath` 是相对 `output/` 的。

> ⚠️ **改了 `viewer.js` / `viewer.css` / `index.html` 必须重建一次索引才会生效。**
> 浏览器读的是 `output/_viewer/` 下的**副本**（`build-manifest.mjs` 末尾
> `copyFileSync` 同步），不是 `scripts/plan-tree-viewer/` 里的源码。
> `smoke.mjs` 直接 `import` 源码（所以它测的是最新代码），
> `check-layout.mjs` 走服务、读的是**副本**（所以它测的是上一次重建的代码）——
> 只改源码不重建，会出现「smoke 全绿而浏览器行为不变」的假象。

命令一览：

| 命令 | 说明 |
|---|---|
| `serve.mjs [--port 4173] [--root <dir>] [--no-open] [--no-auto-index]` | 静态服务（`/` 会 302 到 `/_viewer/`），默认**自动保鲜索引 + 统计 + 脚本台账** |
| `build-manifest.mjs [--root <dir>] [--only <ds,ds>] [--no-stats] [--no-ledger] [--no-assets] [--assets <icon dir>]` | 手动重建索引（含冗余统计、脚本台账、L1 批次对局读数/反思产物与图标同步；`--no-stats` 跳过统计，`--no-ledger` 跳过脚本台账，`--no-assets` 跳过图标同步，见 §4.4）。数据集**自动发现**：四档判定（命名布局 `portfolios/`/`plans/`/`battles/**/plan.side*.json` → 人工裁定表 `datasets.config.json` → 嵌套实验根 → **内容探针**：≤4 层内有裸放的 `GamePlanV1` 即认作 plans），发现面自述落进 `manifest.discovery`，台账外匹配打 `⚠` 提示（§2.4/§6） |
| `pnpm exec gnx scripts/plan-tree-viewer/script-ledger-export.ts --manifest <manifest> --root <root> --out <root>/_viewer/script-ledger.json [--prev <同一文件>]` | 脚本台账桥接（`gnx` 跑 TS）：逐树读 `intents[].script` + `plan_trace*.json`，产出 `PlanTreeScriptLedgerV1` 与逐树 `CompactScriptLedger`。**由 `build-manifest.mjs` 自动调用**（与 `pattern-stats-export.ts` 并列），`build-manifest.mjs --no-ledger` 可跳过（跳过或桥接失败时 `manifest.scriptLedger.ok = false`，**不阻断索引**）。`--prev` 增量：计划的 `mtimeMs`+`size` 与 trace 集合指纹（`traceSig`）都未变的树直接复用旧结果。见「脚本台账（option sequences · P1/P2）」 |
| `smoke.mjs` | 507 项自检：格式化、**anyOf 析取组身份**、**旗标身份与旗标链死链判定**、**意图网解析/诊断/差异**（含 `evidence` 进比对）、**脚本台账（§5.1 六个冻结纯函数 + 三个比率口径 + 事件/策略词表 + 告警四 code）**、**L1 批次键覆盖（新字段词表 / scoreWeights 人话 / sampling 两留痕键的 `:error` 判别 / 顶层段 diff / trace 条目录像 / 反思产物按 basePlanId 挂回）**、**数据集发现的完整性不变量（§2.4/§6：内容探针匹配 ↔ `datasets.config.json` 正面台账逐字一致、exclude 的 glob 不误伤命名布局数据集且必须写 `why`、三态覆盖全部顶层目录、裸树形态 ⇒ plans、`plan_trace`/`plan.side*` 不被当树、命名探针两处实现逐目录一致、serve 的发现面与 `manifest.discovery` 逐 id 一致）**、代际匹配/改写明细、遮蔽、排序、分享码解码、索引 ↔ 磁盘一致性、变动摘要现算对账、统计 schema/合并/阈值、**锚点断言旁档形状**、**测量读数连接与 F10 尺度重算** |
| `check-layout.mjs [--port 4175] [--chrome <path>]` | 30 个场景 · 几何与行为检查（含冗余面板、克隆徽章、r1 自动基准、只看变动、代际时间线、**plans 布局、手臂并排、意图网、V1↔V2 并排、意图网窄窗、一单元多牌组、嵌套实验根、裸树形态数据集（全树没有 `plans/`，§2.4 现场）、模型切片与 `gen<N>` 代际（5 个模型 / 代下拉 r1..r3 / 起草徽章）、脚本台账宽窗/窄窗、无脚本面不渲染空章节、L1 批次 budget 臂全貌 / r1←budget 顶层段 diff / 无 L1 面不渲染空章节**） |

> 统计判据**唯一来源**是 TS 纯函数 `src/runtime/plan-oneshot/pattern-stats.ts`。
> .mjs 侧不重写判据；要手动重算统计时跑桥接脚本（`build-manifest.mjs` 会自动调它）：
>
> ```bash
> pnpm exec gnx scripts/plan-tree-viewer/pattern-stats-export.ts \
>   --manifest output/_viewer/manifest.json --root output \
>   --out output/_viewer/pattern-stats.json --prev output/_viewer/pattern-stats.json
> ```

### 1.1 索引保鲜机制

索引（`manifest.json`：有哪些树 + 摘要 + 评分 + 每棵树冗余统计摘要 + 每棵树脚本台账摘要）必须跟得上
产物，否则新的一代不会出现在侧栏。三层保障，正常用法下都不需要你操心：

| 时机 | 行为 |
|---|---|
| **服务启动** | **不等待**：立刻打印地址、开浏览器，随后在后台判定一次（过期就重建） |
| **每次请求 `manifest.json`** | **不阻塞**：立即返回当前索引；后台按最小间隔（默认 60s）判定一次 |
| **页面长开时** | 每 15s 轮询 `manifest.json` + `index-status.json`；重建中显示「索引重建中」，重建完成弹「新增 N 棵 / 移除 N 棵 · 刷新」，**不动你正在读的树** |

> **为什么「不等待」。** 判定要遍历 `output/` 的产物树（`plans/*.json`、
> `plan.side*.json`、`portfolio.json`、`ratings…`），重建要读完所有计划文件。
> 在机械盘上这是几万次随机读：判据遍历（热缓存）约 2.5s，一次完整重建
> **约 19 分钟**（2026-11-10 本机实测：`output/` 89 个数据集 / 约 4850 棵树，
> 含证据扫描预算）。挂在启动或请求路径上，用户看到的就是「启动卡住」和「页面转圈」。
> 索引已在时一律立即返回；唯一例外是索引**根本不存在**（冷启动）——那一次无物可发，
> 只能等它建完。

**重建超时保护。** 重建子进程超过 `PLAN_VIEWER_REBUILD_TIMEOUT_MS`（默认 30 分钟）仍未退出时，serve 结束整棵进程树（`taskkill /T /F`；`build-manifest` 还会启动 gnx运行统计与脚本台账，只结束父进程会留下子进程继续读写磁盘），并放弃这一轮。原因写进服务日志（一行 `索引重建失败（…）`）与 `/index-status.json` 的 `error` 字段，前端轮询能读到。没有这道保护时，一次卡住的重建会让状态停在 `rebuilding: true`，页面永远拿到旧索引，日志里也只有「重建索引…」一行、没有下文。

```bash
# 产物树特别大时放宽到 30 分钟
PLAN_VIEWER_REBUILD_TIMEOUT_MS=1800000 node scripts/plan-tree-viewer/serve.mjs
```

重建日志逐个数据集打印「模型数 / 树数 / 代际 / 耗时」。单个数据集耗时异常时，先看它的目录形态，再决定是放宽超时还是加进 `datasets.config.json` 的 `exclude`。证据扫描的两个读盘预算（`PLAN_VIEWER_EVIDENCE_MAX_RUNS` /`PLAN_VIEWER_EVIDENCE_MAX_TRACE_RUNS`）见 §4.4；调大它们会同时拉长重建时间。

「过期」的判定只看目录与 mtime，不解析计划正文；但它是一次**全量目录遍历**，
在慢盘上并不廉价，所以只放在后台按间隔跑：
索引缺失 / 产物比索引新 / 数据集目录集合变化（新增或删除 `tournament-*`）/
**查看器源码比索引新**（`build-manifest.mjs` / `viewer.js` / `viewer.css` /
`index.html`——`_viewer/` 下那三份前端文件是 build-manifest 拷过去的副本，
manifest.json 才是这份拷贝的产期；改了源码不重建，页面跑的还是旧副本）/
**统计产物缺失**（`_viewer/pattern-stats.json`）/ **判据源文件比统计新**
（`src/runtime/plan-oneshot/{pattern-stats,rule-key}.ts` 的 mtime 更新 ⇒ 旧统计是
旧判据算的，重算一次）/ **脚本台账产物缺失**（`_viewer/script-ledger.json`）/
**脚本台账判据源文件比台账新**（serve 的 `LEDGER_JUDGEMENT_FILES` = 桥接的
`JUDGEMENT_FILES`，**逐字一致 7 个**：`src/runtime/plan-oneshot/` 的
`{game-plan-v2,game-plan-v1,intent-machine,mesh-stats,chain-stats,rule-key}.ts`
+ `script-ledger-export.ts` 自身；mtime 更新 ⇒ 旧台账是旧判据算的，重算一次）。
统计、脚本台账与索引由**同一次 rebuild** 产出，所以判定同源：
`build-manifest.mjs` 写完索引后依次调 `pattern-stats-export.ts` 与 `script-ledger-export.ts`
（gnx/tsx 跑 TS），再把 compact 视图合并进 `manifest.json` 的每棵树
（`tree.stats` / `tree.scriptLedger`）。

统计产物里另带**判据指纹** `source.judgement`（sha256(pattern-stats.ts +
rule-key.ts + 桥接脚本) 前 12 位）：指纹变了 ⇒ `--prev` 增量缓存整批作废、全量重算，
覆盖「内容变了但 mtime 没变」的极端情况；`manifest.stats.judgement` 同步透传，
`smoke.mjs` 会核对两侧一致。**脚本台账同形**：`source.judgement` 也是 12 位指纹，
`manifest.scriptLedger.judgement` 透传，`smoke.mjs` 核对「产物自述 ↔ manifest」一致；
它的 `--prev` 复用条件比统计多一项——还要求 **trace 集合指纹 `traceSig`** 未变
（重跑批：plan 没改但 `plan_trace*.json` 变了，会正确重算而不是复用）。

```
$ node scripts/plan-tree-viewer/serve.mjs
[plan-tree-viewer] 根目录 …\packages\gi-agent\output
[plan-tree-viewer] 索引自动保鲜 开（后台判定 + 重建；页面立即可用，产物更新后一轮轮询内生效）
[plan-tree-viewer] 打开 http://127.0.0.1:4173/_viewer/     ← 立刻可用，不等索引
[plan-tree-viewer] 索引已是最新                             ← 后台判定结果

# —— 此时锦标赛跑完新的一代，落下 general.r3.json ——
[plan-tree-viewer] 产物比索引新 → 重建索引…                 ← 后台进行，页面不受影响
[plan-tree-viewer] 索引已重建（965ms，共 133 棵树）
[plan-tree-viewer] 冗余统计 133/133 棵树（重算 1 / 复用 132）· 628ms → …\_viewer\pattern-stats.json
```

**实测耗时**（132 棵树 / 7943 条规则，Windows + node 26，温缓存）：

| 步骤 | 耗时 |
|---|---|
| 判据计算本身（`collectPlanPatternStats` ×132） | **246ms**（O(规则数)，亚秒级） |
| 桥接全量重算（含 tsx 冷启动 ~0.4s） | 0.7~1.1s（脚本内计） / 2.4s（含 `pnpm exec` 墙钟） |
| 桥接增量（只重算 mtime/size 变化的树） | 0.15s（脚本内） / ~0.6s 墙钟 |
| manifest 重建（扫描 + 名称表 + 复制资产） | ~0.35s |
| **索引过期时的启动** | **2.3s**（不等重建：后台跑，页面立刻可用） |
| 无需重建时的请求 | 0.05s |

> **慢盘（机械硬盘）上的实测**：本仓 `packages/gi-agent/output/` 放在 5400 转 HDD 上
> （`Avg. Disk sec/Read` 10~22ms、实测仅 38~95 IOPS），同一个 `build-manifest.mjs`
> 一次全量重建在 1144 棵树时是 **390s**（早期测量：逐数据集扫描 `plans/**` 的小文件
> 随机读占 99.3%，gnx/tsx 统计桥只占 1.9s）；2026-11 语料扩到约 4850 棵树后约
> **19 分钟**，成本还包含逐 run 读取 `plan.side*.json` / `summary.json` 与
> `plan_trace.json` 摘要（后者已按 §4.4 的预算抽样）。同一数据集冷/热缓存
> 差 34 倍（20.1s vs 0.59s）。所以上面 `0.35s`/`965ms` 那组数字是**快盘**口径；
> 在慢盘上「启动不等待 + 请求不阻塞」不是优化而是必需。

所以「全量重算」虽然是亚秒级，但每次都带上固定 tsx 启动成本，故统计产物带
`--prev` 增量：mtime+size 未变的树直接搬运旧结果，只有新增 / 改动的树才真正调用
判据函数（实测一次 touch 后 `重算 1 / 复用 131`）。

已实测：落下 `general.r3.json` 后，后台那一轮判定即把索引从 72 棵刷成 73 棵，
页面下一轮轮询（≤15s）「代」下拉出现 r3、侧栏出现 r3、树正常渲染；
删掉文件后索引自愈回 72 棵。删掉 `_viewer/pattern-stats.json` 会连统计一起重建
（`重算 132 / 复用 0`）。

重建期间索引保持可读：`manifest.json` 走**原子替换**（写 `<file>.tmp` 再 rename），
读侧只会看到「旧的完整版」或「新的完整版」，不会读到写了一半的 JSON。

**唯一例外**：如果你不用 `serve.mjs` 而是自己起静态服务器（如
`python -m http.server`），就没有这层自动保鲜——那种情况下每跑完一代手动执行一次
`node scripts/plan-tree-viewer/build-manifest.mjs`。
另外**树正文永远是最新的**（点开时才 fetch 原文件），只有侧栏 / 总览 / 徽章 /
冗余面板这些摘要依赖索引。

### 1.2 手动导入计划 JSON

自动发现只认已知的目录形态（§2 的五档判定）。实验产物的目录层次一直在长，新形态落地到「发现规则跟上」之间有窗口期。这个窗口期用导入补上，**不需要重建索引**：

| 入口 | 操作 |
|---|---|
| 顶部工具栏 `导入计划 JSON…` | 选一个或多个 `.json`；也可以直接把文件拖到页面任意位置（拖入时出现整页提示） |
| 结果 | 侧栏与「数据集」下拉出现一项 `手动导入`；选中的是本批第一个文件的第一棵树 |

支持两种文件：

- **单棵计划**（`GamePlanV1` / `GamePlanV2`）：一个文件一棵树。`plan.side0.json` 这类
  对局归档也照收，文件名只用来做标签。
- **组合稿**（`portfolio.json`）：`generalPlan` 是「卡组序号 → 计划」的对象，每个内联计划
  各自成树；`singles[]` 通常只有 `planRef`（引用，不含正文），这类条目会被跳过并在提示里说明。

导入的树**不伪装成索引里的树**：

- 树头有横幅写明来源文件与「不在索引里」，并且**不渲染**代际对比与 ⑤ 冗余统计
  （那两节的数字来自索引期产物，导入的树没有）。
- ③a 脚本台账的**静态面**照常渲染（直接读计划正文）；实战事件账不可用。
- ①b 实战证据按 `planId` 匹配：索引里有同名计划的战斗结果时照常显示，没有就不显示。
- 解析失败按文件逐条报错，一个坏文件不影响其它文件，也不会破坏上一次导入的结果。

导入只存在于当前页面内存里：刷新后回到索引视图，不会被写进 `manifest.json`，也不参与 `#` 路由（分享链接不会指向导入的树）。

---

## 2. 被可视化的数据

工具**自动发现** `output/` 下所有含决策树的目录（`_` 开头跳过），不写死数据集名。
判定顺序（实现唯一来源 = `build-manifest.mjs` 的 `resolveDiscovery()`，
**serve 的保鲜判定与 smoke 的不变量断言都走它**）：

1. **命名布局探针**：目录里有 `portfolios/` `plans/` V3 演化根（`comparison.json` + `out/` 或单臂 `out/training-summary.json`）`battles/` `batches/` 之一
   ⇒ 该布局；**优先级 `portfolios` > `plans` > `v3` > `battles`**；
2. **人工裁定表** [`datasets.config.json`](./datasets.config.json) 的 `exclude`（只作用于下一档候选）；
3. **嵌套实验根**：任何子目录带 `plans/` ⇒ 该目录自己不建数据集（第二层各自成集，§2.1）；
4. **内容探针**：目录里 ≤4 层裸放着合法 `GamePlanV1` ⇒ 当 `plans` 布局，**根锚 = 该目录本身**
   （§2.4）。

五种产物形态：

| 布局 | 目录形态 | 代际轴 | 导航维度 |
|---|---|---|---|
| **portfolios**（锦标赛组合树） | `<ds>/portfolios/<模型>/<版本>/<卡组单元>/plans/{general,single.<label>}.r<N>.json` | `r0 → r1 → …`（反思轮次） | 模型（**目录名**，锦标赛按模型分目录） / 卡组 / 层(General·Single) / 代 |
| **plans**（规范树源） | `<ds>/plans/` 下递归 `**/<名字>.json`（内容判别，命名不限） | 文件名里的 `r<N>`；文件名没说时用 `gen<N>/` 目录名（§2.4） | 模型(**本代产出者**) / 单元(目录全路径) / 层 / 标签(`label`) / **形态(V1·V2)** / 代 |
| **v3**（V3 / V3-Me 演化管线） | 多臂 `<ds>/comparison.json` + `out/<arm>/…` 或单臂 `<ds>/out/`（含 `r0..rN` 快慢环、`g0..gN` 种群、`MetaInsight`、后冻结 H 评估） | 单线 `r0..rN`；种群 `g0·c<i>` / `g<G>·ne<i>` / `g<G>·me<i>` / `g<G>·pub` | 模型 / 臂(`arm`) / 层 / 候选或轮次 + **演化总览视图**（H 轨迹 / 95% Bootstrap CI / 种群谱系） |
| **battles**（`plan:batch` run 归档） | `<ds>/battles|batches/<批>/[<分组>/[<手臂>/]]plan.side<N>.json` | 手臂名（控制组 → 处理组 → 变体） | 模型（**本代产出者**） / 卡组 / 种子 / 手臂 |
| **裸树形态**（内容探针，2026-10-13 起） | `<ds>/…/<组>/<run\|gen<N>>/plan[.<x>].json`——**全树没有 `plans/`** | 文件名里的 `r<N>`；默认 `r0`；`gen<N>/` 目录名可补代 | 模型(**本代产出者**) / 单元(相对数据集目录的全路径，如 `loop/glm-5.3`) / 代 |
| **嵌套实验根**（编排器产物） | `<ds>/<子实验>/{plans,batches}/…` | 同 plans | 同 plans（数据集 id = 相对路径 `mini-tournament-20260919/iterate`） |

**模型轴口径（2026-10-13 起）**：模型 = **本代产出模型**，取 `plan.author` **之前**先看树旁档
`<out>.harness.json` 的 `model` 键：

```
model       = harness.model ?? plan.author     ← 侧栏 / 总览 / 代际分组用的轴
authorModel = plan.author                       ← r0 起草者（增量键，两者不同时树头出「起草 X」徽章）
```

理由与现场见 §2.4：`plan.author` 的含义是「**r0 起草者**」——它只在 `run-plan-author.ts` 被写入，
**`plan:reflect` 原样沿用、从不改写**，所以「一条基准计划被 N 个模型各自反思」的实验里 author 表达不了
本代产出者。目录名不参与模型轴（历史上不可靠）。`portfolios` 布局是例外：它的模型轴取**目录名**
（锦标赛按 `<模型>/<版本>/` 分目录，这是该布局的契约）。

四条要点：

- **`plans/` 优先于 `battles/`**。`plans/` 是规范原档、`battles/` 是「跑到过它的 run 归档」，
  同一个数据集两者都有时若选 battles，同一棵树会被索引两次。选 `plans` 后 run 目录**仍然被读**，
  但只用来挂**实战证据**（见下）。
- **run 归档根不止 `battles/` + `batches/`**，收集实战证据时另做**内容发现**：数据集的
  任何直接子目录里（≤3 层）藏着 `plan.side*.json` 的也算 run 归档根——实测这一族名字
  各写各的：`arena/`（plan:arena，`<根>/<分组>/runs/<对>/`）、`arena-d0…/`（facility）、
  `arenas/`（协议校准）、`tournament/`（plan:tournament，run 目录直接是子目录）、
  `battles-51/` `run/` `asym-run/`（旧脚本）。**只放宽实战证据的收集面，不进建树路径**
  （`probeLayout` / `scanBattles` 仍只认命名根）：否则 arena 里每局归档的
  `plan.side*.json` 会被当成一棵新树重复索引。skillboost-ab-20260924 的现场就是这条：
  1360+ 局跑在 `<ds>/arena/g<N>/runs/` 下，修前树的 ①b 面板写「该树未出现在任何
  run 目录里」，修后 55 棵树挂上实战证据（272 局 / 胜率 28.3% / 覆盖率 85.4%）。
- **`plans/` 的解析以内容为准、以目录层次为单元**。文件名各轮实验不统一
  （`single.r2.json` / `v1.seed99500010.json` / `single.d0-mirror.s1.json` / `general.0.r0.json`），
  故用 `isPlanDoc`（有 `planId` + `version` + `opening` + `rules`）正向判别，旁档由后缀排除；
  `unit` 取计划文件所在目录相对 `plans/` 的**全路径**（`r8-d0/iter1-weak-discipline` 这种
  变体关系不能被拍扁），但**末段是 `gen<N>` 的目录不算单元层次**——它只承载代际（否则
  `loop/<模型>/gen1|gen2|gen3` 会变成一个模型三个单元，代际 diff 与「代」下拉全丢，§2.4）。
  `model` 取 **本代产出模型**（`harness.model` 优先，回落 `plan.author`）——**不看目录名**：
  实测 `plans/qwen-max/` 里的 author 是 `qwen3.8-max-0902`，按目录名建轴会把同一个模型拆成两个。
- **同一棵树会在多个 run 目录里重复出现**（镜像对局两侧、不同对手的对局），
  battles 布局按 planId 去重并把其余位置记进 `tree.appearances`。

其余数据来源：

| 项 | 位置 |
|---|---|
| 组合清单（仅 portfolios） | 同目录 `portfolio.json`（`PlanPortfolioV1`：General 引用 + 各 Single 的对手牌组） |
| 评分（仅锦标赛） | `output/<ds>/ratings/by-model/ratings.json`（`模型@rN` 的 μ/φ + 胜平负）、`by-model-deck/`；实验 run 无评分，徽章自动留空 |
| **实战证据** | run 目录（`<ds>/battles|batches/**` + 内容发现的 `arena/**` `tournament/**` 一类，见上）里的 `summary.json`（+ `summary.side<N>.json`）按 **planId** 挂回树：战绩 / 平均轮数 / 覆盖率 / 兜底率 /**逐规则匹配表**（`perRuleHits` / `perRuleThenMiss`，键就是 `rule-key.ts` 的归因键）。同一个 run 目录里同一个 planId 只取一次（side 号小者优先）——镜像对局两侧是同一棵树，两个 summary 相加会把 16 局算成 32 局 |
| 卡组名 | `<ds>/deck-labels.json` 的 `decks[].deckName`（水早 / 蟹赛…）。本数据集没有时**兜底扫兄弟数据集**——同一批卡组在锦标赛目录里带名 |
| **树自己的牌组** | 每棵树带 `ownDeckCode` / `ownCharacters` / `deckName`，全部由**它自己的** `context.deckCode` 解出。单元级映射（`unitLabels` / `unitDeckName`）只在「该单元确实只有一套牌」时才写；一旦发现第二种就整体撤下并记进 `unitMixed`。理由见 §2.2 |
| 冗余模式判据 | `src/runtime/plan-oneshot/pattern-stats.ts` 的 `collectPlanPatternStats(plan)`（设计文档 `docs/records/archived/feature/2026-09-11-pattern-stats-and-compression-prompt.md` §2.1） |
| 冗余统计产物 | `output/_viewer/pattern-stats.json`（逐树全量 + compact 视图；由 `pattern-stats-export.ts` 经 gnx 产出） |
| 名称 | 静态扫描 `packages/data/src/**` 的 JSDoc `@id`/`@name`（1781 条，覆盖卡牌/角色/技能/召唤物/状态） |
| 分享码字表 | `packages/assets-manager/src/data/share_id.json`（10KB，用于把 deckCode 解成牌表） |
| **图标资产** | 卡面缩略图：`packages/ui_assets/icon/<defId>.webp` → 兜底 `packages/card_images/<defId>.webp`（**互补**：实测 mesh-v2-p4 用到的 26 个 defId，前者匹配 12、后者匹配 24、并集 26）。矢量图：`packages/web-ui-core/src/svg/*.svg`（元素骰 / 伤害 / 护盾 / 充能 / 卡种 / 流程）。只搬**这轮索引真的用到**的那部分到 `output/_viewer/assets/`（实测 189 个 defId + 35 个 svg ≈ 3.7MB），mtime+size 未变则跳过 |
| 实战证据产物 | `output/_viewer/evidence.json`（~1MB，逐规则匹配表；页面按需拉一次，manifest 里只放轻量摘要 `tree.evidenceSummary`） |

### 2.1 嵌套实验根：编排器把实验根又套了一层（踩坑记录）

**现场**：`mini-tournament-20260919` 在查看器里整个消失。它目录里既没有 `plans/`
也没有 `battles/`，只有两个子实验根：

```
output/mini-tournament-20260919/
  base-run/{plans,batches}/…      ← anchor-experiment 的 r0 基线
  iterate/{plans,batches}/…       ← scripts/ops/plan-iterate.ts 的逐轮产物（r0..r3）
```

旧的 `discoverDatasets` 只看 `<数据集>/plans` 这一层，于是这种「多套一层」的产物完全
不可见。同一根因还波及 **11 个实验根**：

| 数据集 | 子实验根 |
|---|---|
| `mini-tournament-20260919` | `base-run` / `iterate` |
| `anchor-exp-v40` | `run` / `iterate`（`cross` / `cross-r0` 见下） |
| `compression-ab2-20260913` | `control` / `treatment` |
| `effort-ab-20260913` | `high` / `max` |
| `plan-oneshot` | `whale-mama-20260910` |

现在扫**两层**：子实验根各自成为一个数据集，`id` 用相对路径
（`mini-tournament-20260919/iterate`）；其余维度（模型 / 卡组 / 层 / 代）一个不变，
于是「r0→r1→r2→r3 逐轮修订」在代际时间线与 `⓪ 变更` 面板里照常工作。

三条边界：

1. **嵌套层只认 `plans/`**。编排器必然同时写 `plans` 与 `batches`，嵌套层再认 `batches`
   会把**同一批树按 run 目录二次索引**——而交叉评估的 run 目录名是「模型对 × 卡组对」
   （`<A>__<B>/d0-d1`），拿它当「代际」只会得到一串不可读字符串。
   顶层的 `battles` / `portfolios` 照旧（那里是它们唯一的存在形式）。
2. **嵌套的 `portfolios/` 也不认**：实测 `plan-oneshot/whale-mama-20260910` 用的是
   `portfolios/<臂>/<模型>/<版本>/<单元>/plans`（比标准布局多一层臂），现有扫描器读不了，
   认了只会多出一个 0 棵树的空数据集。
3. **`batches/` 与 `battles/` 同义**：早期 `plan:batch` 落 `battles/`，
   `anchor-experiment.ts` / `plan-iterate.ts` 这套编排器落 `batches/`。
   `ARM_TOKEN_RE` / `ARM_ORDER` 另补了 `anchor` / `ctrl` 两条臂（`ctrl` 在前 = 对照先于处置）。

**已知的重叠**：编排器的 r0 是从上游根**复制**过来的（实测
`mini-tournament-20260919/base-run/plans/…/anchor.d0.r0.json` 与
`iterate/plans/…/anchor.d0.r0.json` 的 planId 逐字节相同）。两个根都建了数据集，
r0 因此在两处各出现一次——这是流水线的产物事实，不是索引去重能「修」的东西；
强行去重反而会让「base-run 到底跑出来什么」变得不可见。

回归断言（`smoke.mjs`）：嵌套实验根被发现且判定为 plans、id 是相对路径、
**嵌套层不把 batches 当树源**（`anchor-exp-v40/cross*` 必须不出现）、`probeLayout` 的优先级
（plans 与 battles 同时在 ⇒ 选 plans）、`batches` 映射到 battles 布局、`parseArm` 认得
`anchor`/`ctrl` 且 `ARM_ORDER` 把 `ctrl` 排在 `anchor` 前。`check-layout.mjs` 另有两场景
打开 `mini-tournament-20260919/{iterate,base-run}` 的真实树：数据集进得了下拉、`iterate`
给出 r0..r3 且 r2 自动取 r1 为基准、`base-run` 只有 r0 且不出变更面板、树头牌组徽章正常。

### 2.2 牌组身份属于树，不属于单元（踩坑记录）

**单元 ≠ 牌组。** 早期把 `unitLabels` / `unitDeckName` 按 `${model}|${unit}` 存，
隐含假设「一个单元 = 一套牌」；而 `plans/<模型>/` 这种布局里一个目录常放好几套牌，
写入是「最后写入者胜」，于是同目录所有树都被贴上最后那套牌的标签。现场：

```
candidates-ab-v40/plans/deepseek-v4.1-flash/
  cand.d2.json / single.d2.json   重云 / 雷电将军 / 申鹤              ← 雷鹤
  cand.d5.json / single.d5.json   纳西妲 / 纯水精灵·洛蒂娅 / 菲谢尔
  cand.d6.json / single.d6.json   莫娜 / 凝光 / 芭芭拉                ← 最后扫到，覆盖了全单元
```

页面上三棵树全标成「莫娜-凝光-芭芭拉」，而 d2 那棵其实是雷鹤（② 开局里的牌组面板
一直是对的——它本来就解这棵树自己的 `deckCode`，只有**标签**串了味）。

现在是两层口径：

1. **每棵树自己带牌组身份**（`ownDeckCode` / `ownCharacters` / `deckName`，都从它自己的
   `context.deckCode` 解出）。侧栏、总览、树头徽章、卡组下拉一律优先用它；
2. **单元级映射只在无歧义时才存在**：`finishUnitDeckIndex` 一旦发现某单元下出现第二种
   `deckCode`，就把该单元的 `unitLabels` / `unitDeckName` **整体撤下**（不是保留第一套——
   留着任何一套都是误导），并记进 `unitMixed` / `unitDeckCount`。UI 于是显示
   `deepseek-v4.1-flash · 3 种牌组（重云 / 纳西妲 …）` 而不是瞎标一套。

实测这个坑波及 **9 个数据集**：`candidates-ab-v40`（3 套/单元）、`seq-fields-ab[-r2/-r3]`
（每个手臂目录 2 套：d0-mirror + d2-mirror）、`decision-discipline-*` 四个、
`compression-ab-20260911`（root 下 2 套）。

回归断言（`smoke.mjs`，全语料）：

- 每棵树的 `ownCharacters` 必须等于它自己 `ownDeckCode` 的解码结果（693 棵逐棵核）；
- 每棵树的 `ownDeckCode` 必须等于 plan 原文的 `context.deckCode`；
- `unitMixed` 的计数必须等于该单元下真的出现过几种 `deckCode`；
- **有歧义的单元不许留单元级标签**（`unitLabels` / `unitDeckName` 都查）；
- 语料里确实存在多牌组单元（否则上面几条是空跑）。

`check-layout.mjs` 另有一条端到端场景直接钉住原始现场：打开 `cand.d2` 那棵树，
断言树头徽章是「重云/雷电将军/申鹤」、**不含**莫娜/凝光/芭芭拉，且 tooltip 里带着本树的
`deckCode`；卡组下拉对多牌组单元显示「3 种牌组」。

### 2.3 schema 覆盖

查看器跟进 `game-plan-v1.ts` 的**序列设施**演进（2026-09-14 起）：

| 设施 | schema 形态 | 查看器行为 |
|---|---|---|
| **F4 析取组** | `when` 的一项可以是 `{ anyOf: [原子条件, …] }`（组内**或**，外层仍是**与**；不允许嵌套） | 渲染成括号组 `任一(a 或 b 或 c)`；`conditionKey` 把整组**排序后**序列化成一个不透明元素——否则 `{anyOf:…}` 会因缺 `field`/`op` 而互相碰撞，diff 与遮蔽判定会全错 |
| **F1 旗标** | 规则上的 `sets`（本局作用域，跨回合持久）/ `setsTurn`（回合作用域，切换清零）；读取用 `plan.flag.X` / `plan.turnFlag.X` | 旗标 chip + **④b 计划旗标链**面板；`sets`/`setsTurn` 参与规则身份，故「只改了旗标」也会被标成一次修改而不是「未变」 |
| **F2 回合内动作史** | `self.lastActionCase` / `self.skillUsedThisTurn.*` / `self.cardPlayedThisTurn.<defId>` | 中文标签（`本回合已用过元素战技` 等） |
| **F3 实体可观察性** | `(self\|opponent).{active,characters.N}.hasStatus.<id>` / `.(summons\|supports).has.<id>` / `.equipped.<tag>` / `.shield` | 中文标签（id 走名称表解析成卡名） |
| **P0-3 字段补齐**（2026-09-19） | `{active,characters.N}.maxHealth` · `.combatStatus.has.<defId>` · `.(summons\|supports).<defId>.var.<name>` · `.{active,characters.N}.nightsoul`（不在场 = 0） · `hand.attached.<id>` / `hand.<card>.attached.<id>` / `hand.countAttached.<id>`（**只有己方**——对手 handCard 的 attachment 在 `exposeState` 恒为空） | 全部进 `FIELD_RULES` 中文标签；`smoke.mjs` 对全语料断言「**0 个未识别字段**」，新字段漏补会立刻红 |
| **`then.allow_effectless`**（费用修正传递 P1/c3） | 仅 `playCard`：`true` = 显式放行「明知无效也按它打」的候选（手牌附着 208 / `eventEffectless` tag）。默认 `false` | 渲染成 `放行无效化候选` mod。**只有显式 `true` 才画**（默认与 `false` 同义）；不画就等于「改了但看起来没变」 |
| **`then.prefer_reaction`** | 软偏好（不作为硬过滤），词表 = core `Reaction` 枚举 snake_case | 走 `REACTION_CN` 中文词表（`融化` / `月绽放` / `结晶（火）`…），未知值原样显示 |
| **`opening.mulligan[].when`**（P2-8） | **增量可选**闸：省略或 `[]` = 恒真。求值行为与 `DecisionRuleV1.when` 同源（`evaluateWhenAll`），作用域仅起手换牌 | 渲染成 `IF <条件>` 前置 chip。**`when` 必须进变更身份**——否则「只加了一条闸」会被报成未变（旧实现整键漏比） |
| **`selectCard[]`**（P2-9） | **plan 顶层**键（不在 `opening` 里），与 opening 三节同形：数组序求值、无 `priority` 字段。`{when?, choose: {cardDefId\|cardTag}, reason}`；全不中 ⇒ 引擎代选第一候选 | ② 区块新增「选牌」子面板 + 变更面板 `selectCard` 分组；`choose` 的 `cardDefId` 优先于 `cardTag` 且两个都写时会显示兜底 tag |
| **锚点断言旁档**（`AnchorAssertionsV1`） | `<planFile>.anchor-assertions.json`（author 直落）或 `<planFile 去 .json>.anchor-assertions.json`（`plan:batch` 归档形态 `plan.side0.anchor-assertions.json`） | 见 §3.9 ①c 锚点断言 |
| **测量读数**（protocol v3 家族） | `arena-report.json` / `gate-report.json` / `select-report.json` + plan-iterate 的 `summary.json` | 见 §3.10 ①d 测量读数 |
| **opening 三节无 `then`** | `chooseActive`（`characterDefId`）/ `mulligan`（`keep`\|`toss`）/ `reroll`（`keepElements`）与 `DecisionRuleV1` **形态不同** | 变更面板的开局区块走**专用渲染器** `renderOpeningSummary`，不能复用规则渲染器（复用过会渲染出 `unknown unknown`）；`smoke.mjs` 对全部语料断言「规则必有合法 `action_case`」+「opening 条目必无 `then`」 |
| **GamePlanV2 意图网** | `version: "GamePlanV2"` + `intents[]`（`id`/`kind`/`label`/`entry_when`/`entry_priority`/`rules[]`/`next[]`/`success_when`/`fail_when`/`interrupt_when`/`horizon`/`evidence`）。**顺序不带含义**：一切由 `entry_priority` 与 `IntentEdgeV2.priority` 决定；V1 是它的退化情形（无 `intents` ⇒ 决策全落全局链） | 见 §3.7 意图网视图；`form` 由 `plan.version` 推出（**不靠目录名猜**——同一目录下 v1/v2 混放的情形存在），进树头徽章、侧栏小标与总览列 |
| **脚本（option sequences · P1/P2）** | `intents[].script` = `{steps[]（非空）, after_exhausted?}`（P1 只有 `steps`）；步 = `{id?, checkpoint[]?, then, reason, on_step_miss?, on_checkpoint_fail?}`。**`steps[]` 是 V2 里唯一「数组序 = 执行序」的位置**（步没有 `priority` 键，校验 #14 直接拒收）；执行序 = 脚本 → 局部规则 → 相位/全局规则。只参与 `choosePlanAction`，其余四类决策逐字节不变 | 见「脚本台账（option sequences · P1/P2）」：意图卡 `SCRIPT` 块（步序列）+ `③a 脚本台账` 章节（静态面 + trace 事件账）+ 意图网 `脚本 N ↻` 徽章 + 树头台账徽章。**P1 计划不含 `script` 键 ⇒ 整个 `SCRIPT` 块与台账章节都不渲染**（不是空块） |
| **L1 批次（2026-10-09/10）**：`values` / `budget` / `then.scoreWeights` / 新字段词表 / `sampling` 两留痕键 / trace 新键 / `resultClaims` / 强度闸 | 见 **§5「L1 批次键覆盖（2026-10-09/10）」**（逐键 → 渲染落点 → 降级行为的完整清单） | schema 侧进 `④c 价值表与骰预算` 与 `⓪` 顶层段 diff；trace 侧进 `①e 对局读数`；反思产物进 `①f 反思产物`。**五处全是「无此键 ⇒ 整块不渲染」**，老产物逐字节不变 |
| **B7-a 环境随机段**（`plan.chance`，2026-11） | 顶层可选键。三类节点：`chance`（`event{kind,model,version,targetDefId?,drawCount?}` + `branches[]`，末条必须是无条件兜底）/ `decision`（`candidates[]` + `tieOrder?`）/ `leaf`（`source` ∈ terminal·engineFact·llmPrior）。结构校验在 `src/runtime/plan-oneshot/chance-node.ts` 的 `validateChanceNode` | 见 §3.13「⑦ 环境随机段」。**只渲染结构，不重算 EV**（期望值依赖执行期的公开状态与模型输入，索引层没有那些输入）。`build-manifest` 另把结构计数写进 `tree.chanceSummary`（树头徽章读它）；**没有 `plan.chance` 的树整节与徽章都不渲染** |
| **B8 座位字段**（2026-11） | `self.side`（整局不变的物理座位）/ `self.firstMoverThisRound`（回合开始快照；开局、错过回合开始、静态回放 ⇒ 不可求值，引用它的条件判假） | 进 `FIELD_RULES` 中文标签（静态字段，不受 `--sequence-fields` 影响）；`smoke.mjs` 的全语料「0 个未识别字段」断言覆盖它们 |
| **D1 行动窗口下界**（2026-11，late-play P2） | `self.canActAgainThisTurn`：双方都未宣布结束且骰池非空。**只作「回合还开着吗」的闸**，不编码候选级快慢时机 | 进 `FIELD_RULES` 中文标签；候选级时机判断仍归 `fields-lint` 的 play-timing 与 spend-planner |

未识别字段仍退化为原路径显示（绝不抛错），所以 schema 再演进时最坏情况只是「标签不够人话」。

两个 schema 的结构（`src/runtime/plan-oneshot/game-plan-v1.ts` / `game-plan-v2.ts`）：

```
GamePlanV1
  version / planId / parentPlanId / createdAt / author / sampling
  context      { deckCode, opponent: mirror | known_deck | unknown_deck, gameVersion }
  predictions  { winRateEstimate, expectedRounds, confidence, keyThreats[] }
  opening      { chooseActive[], mulligan[], reroll[] }
  phases[]     { phaseId, when[], rules[] }        ← 命中即把 rules 前置到本层 global 链之前
  rules[]      { priority, when[], then, reason }  ← 主政策：首个 when 全真者胜出
  fallback     { policy: baseline | conservative | declare_end }
  chance?      { kind: chance|decision|leaf, … }   ← B7-a 环境随机段（可选；结构见 chance-node.ts）

GamePlanV2 = GamePlanV1 + 意图层（其余字段逐字不变）
  intents[]    { id, kind?: setup|pivot|convert|burst|survive|exit, label?,
                 entry_when[]?, entry_priority,          ← 入口仲裁（大者先）
                 rules[],                                ← 局部链（与全局 rules 同一 schema）
                 script?: { steps[], after_exhausted? },  ← P1/P2 脚本（数组序 = 执行序，唯一破例）
                 next[]?: { condition[], to, priority }[], ← 声明边（同源内大者先）
                 success_when? / fail_when? / interrupt_when?,
                 horizon?: { min?, max? },               ← 动作数闸（不是预算）
                 evidence?: { source: author|skeleton|…, confidence? } }
```

读法的第一性差异：V2 里 `intents[]` 的**数组顺序不得当成优先级**，全局链与意图网
**共同**构成决策面（设计 D-6 `docs/records/archived/architecture/2026-09-15-strategy-mesh-unification.md`）；
唯一的破例是 `intents[].script.steps[]`——那里数组序**就是**执行序（步没有 `priority` 键）。

**执行期行为**（`src/runtime/plan-oneshot/rule-chain.ts`，查看器严格复刻）：

- **层主序优先于 priority**：组合模式下实际链 = `Single 层整体` ++ `General 层`；
  Single 即使 priority 数值更大也仍然先被求值。General 不是「兜底单树」，
  它始终作为第二层参与。
- 层内：`命中阶段的 rules` 前置到该层 `global rules` 之前，然后整体按
  `(priority, 原顺序)` 稳定排序。
- 静态回放的上界口径 = 所有阶段的规则都进链；执行期只有匹配到的那一个阶段进链。

### 2.4 树不在 `plans/` 下：裸树形态与数据集裁定表（踩坑记录）

**现场（2026-10-13）**：`output/offpolicy-reflect-probe-20261011` 在查看器里整个不存在——
不是没产物，而是**产物就在那儿、索引永远不去看它**。这个目录有 17378 个文件、**60 棵合法
`GamePlanV1` 树**（+10860 份逐局 `plan_trace.json` +75 份 `plan.side<N>.json`），树的位置是：

```
output/offpolicy-reflect-probe-20261011/
  control/run{1,2,3}/plan.c{1,2,3}.json                    ← 顶层三组（control/treatment/negative）
  treatment/run{1,2,3}/plan.t{1,2,3}.json
  negative/run{1,2,3}/plan.n{1,2,3}.json
  loop/<模型>/gen{1,2,3}/plan.r{1,2,3}.json                 ← 5 个模型 × 3 代
  models/<模型>/{control,treatment,negative}/run{1,2,3}/…   ← 逐模型分桶
  arena-gen3/runs/<A>.vs.<B>/plan.side{0,1}.json            ← 75 份 run 归档（只该当实战证据）
```

**没有任何一层有 `plans/`**，所以旧的「命名探针 + 第二层 `<子>/plans`」两档规则全都判不出来。
更隐蔽的是第二重失效：`serve.mjs` 的保鲜判定**只在已被发现的数据集上摸 mtime**，
再比对「数据集目录集合」——而这个目录从未进过任何一档，于是
**「产物比索引新」永远不成立**，索引不会重建，侧栏里就一直没有它。产物在那儿躺了两天。

**修法**（四档判定，见 §2 开头）：

1. **内容探针**：目录里 ≤4 层裸放着合法 `GamePlanV1`（`isPlanDoc`：`planId` + `version` +
   `opening != null` + `rules[]`）⇒ 当 `plans` 布局，`plansRoot = "."`（根锚 = 数据集目录本身）。
   `unit` 自然变成相对数据集目录的全路径（`loop/glm-5.3/gen2`）——那正是这类产物的分组坐标。
2. **只认 plans，不认 battles 内容发现**：`plan.side<N>.json` 是 run 归档（同一棵树按对局
   重复几十份），拿它建树会把 `plan-oneshot/*-baseline-*` 那类归档目录也拉进来。故
   `scanPlans` 在根锚形态下**按名剔掉** `plan.side<N>.json`；它们照旧只作为实战证据
   （`battleRoots(..., { all: true })` 的内容发现）挂到树上。
3. **人工裁定表 [`datasets.config.json`](./datasets.config.json)**：把「有意不索引」从
   README 散文升级成**数据**——
   - `exclude[]` = 黑名单（`{ id: <id 或 glob>, why }`），**只作用于内容探针的候选**。
     这条限定很重要：否则一条 `*-smoke-*` 会把**已经入索引**的
     `mesh-v2-p2-smoke-20260915` / `tournament-smoke-3m` 误伤掉（命名布局的目录一律不看本表）。
   - `expectContentProbe[]` = **正面台账**：内容探针的匹配集合必须与它逐字一致。
     多一个（新实验落了新形态的裸树）或少了（目录被删/改名/退化成 run 归档）都会让
     `smoke.mjs` 失败、并在重建日志里打一行 `⚠`，等人工裁定「入索引」还是「进 exclude」。
     **这就是「不再出现静默盲区」的机械保证**（§6 的接入规范）。
4. **serve 侧的静默盲区闸**：`indexStale()` 增加一条廉价判据——「出现了索引自述
   （`manifest.discovery`）里从未见过的顶层目录」⇒ 立刻判过期、交给重建去跑真正的发现。
   成本只有一次 `readdir(output/)`。**只靠 mtime 是抓不到这类目录的**（旧索引连它存在都不知道）。

三条边界：

- **内容探针有体积闸（1MiB）**：`hidden-estimate-ab-*` 下有 600MB 的 `rl-dataset.*.json`
  与 60MB 分片，`JSON.parse` 一个要十几秒；不加闸一次全库探针从 ~1s 涨到 ~34s。
  闸门理由是实测的：全库 1325 棵已索引树里最大的一棵 **120KB**、中位数 20KB ⇒ 1MiB 留了
  ~8 倍余量。超限文件**只跳过探针**，不影响命名布局与人工台账（真被探针选中的目录，
  其树仍由 `scanPlans` 正常读入，那里没有体积闸）。若将来某个数据集只有一棵 >1MiB 的裸树，
  它不会被自动发现——但 `discoveryAudit().unindexed` 与重建日志会列出它（**不静默**）。
- **有子目录带 `plans/` 的目录不再走内容探针**（顺序在内容探针之前）：否则
  `mini-tournament-20260919` 会把 `base-run/plans` 与 `iterate/plans` 的树**再索引一遍**。
- **模型轴：为什么 60 棵树一开始全归 `deepseek-flash`（2026-10-13 第二修）**。
  本实验是「**一条基准计划**（L1 base 臂，planId `8ccc6dee048d`）+ 5 个模型各自反思」——
  `loop/<模型>/gen<N>/`（逐代闭环）与 `models/<模型>/{control,treatment,negative}/run<N>/`
  （5 模型 × 3 臂 × 3 次）两条子链。而 `plan.author` 的含义是「**r0 起草者**」：
  它只在 `run-plan-author.ts` 被写入，**`plan:reflect` 原样沿用基准计划的 author、从不改写**
  （实测 `reflection.json.revisedPlan.author` 在 48 棵树上恒为 `deepseek-flash`，
  而同期 `<out>.harness.json` 的 `model` 是 `glm-5.3` / `qwen3.8-max` / …）。
  **这不是「本实验格式与旧版不一致」，而是既有行为**：旧数据集看不出问题，
  只因为它们的 r0 就是各模型自己起草的（`plan:author --model X`），author 天然带上了模型名。

  | 口径 | 值 | 承载 | 覆盖度（全库 1385 棵） |
  |---|---|---|---|
  | 本代产出模型 | `harness.model` | `<out>.harness.json`（`label: reflect`） | 664 棵有旁档；其中 **616 棵 `model === plan.author`** |
  | r0 起草者 | `plan.author` | 树正文（reflect 不改写） | 全部 |

  **唯一不一致的 48 棵就是本数据集**（12 棵 `loop/<模型>/gen<N>` + 36 棵 `models/<模型>/…`），
  所以修法是把模型轴改成「`harness.model` 优先、回落 `plan.author`」——对其余 52 个数据集
  **逐字节零变化**（smoke 用 `authorModel === model` 逐棵钉住），本数据集则从 1 个模型恢复成 5 个
  （各 12 棵）。两者不同时树头出「起草 X」徽章，`tree.authorModel` 增量落档，
  避免「侧栏说 glm-5.3、树正文写 author: deepseek-flash」这种自相矛盾的观感。
  **边界**：代际链按 `${model}|${unit}|${layer}|${label}` 分组，所以「r0 由 A 起草、r≥1 由 B 反思」
  的**混合**数据集会把两代分到不同模型组、⓪ 变更面板静默缺席——构建器为此加了
  `modelSplitKeys()` 守卫：触发就打 `⚠` 进日志 + 落 `manifest.datasets[].modelSplits`，
  smoke 断言全库为空（当前 0 组）。
- **代际轴：`gen<N>/` 目录只承载代际（同批第二修）**。本数据集的单元是 `loop/<模型>/gen<N>`，
  而 `unit` 取的是「目录全路径」⇒ 三代各自成单元，`plansByCtx` 的代际分组直接失效
  （「代」下拉只有一项、r2 树也不出 ⓪ 变更面板）。修法：**单元末段是 `gen<N>` 时据此定代并把该段从
  单元里去掉**（文件名自带 `r<N>` 时仍以文件名为准，既有口径不变）；只在文件名没说时
  （`parsePlanName().genExplicit === false`）才用目录名补代。于是 `unit = loop/glm-5.3`、
  代 = r1/r2/r3，r2←r1 与 r3←r2 的相邻代 diff 都回来了（r1 没有 r0 可比——gen0 基准计划不在本数据集内）。
  **不要**把 `run<N>/` 也这样折：`control/run1..3` 是**重复运行**不是代际，折进去会
  让三棵同 gen 的树撞同一个 `tree.key`（实测 `option-seq-ab-*` / `skillboost-ab-*` 的 `r<N>` 单元
  也是这个性质，故只认 `gen<N>`）。
- **副作用（按 planId 连接是既有行为，不是新 bug）**：本数据集的 r0 基准计划 `planId`
  与 `output/l1-integration-battles-20261010/batches/base/plan.side0.json` **相同**
  （off-policy 探针就是接着 L1 的 base 臂继续做反思的），而 **①f 反思产物的挂接口径
  本来就是「按 `planId` 连接、不做内容比对」**（§4.4）。此前那个数据集静默不可见，
  于是 50 份 `replay-report` / 50 份 verdict doc 谁也没挂上；现在它入索引后，这批读数
  **按设计挂到了 L1 base 臂那棵树上**（实测 ①f 渲染 218 行）。因此 `check-layout.mjs` 的
  `l1-absent` 场景从「①f 不渲染」改成「④c / ①e 不渲染，①f 渲染且确有内容行」——
  这是本次修复**暴露出来的既有行为**，不是回归。

回归断言（`smoke.mjs`）：内容探针匹配集合 ↔ 正面台账逐字一致、exclude 表匹配 glob 且
**不误伤**已入索引的 smoke/probe 数据集、三态覆盖全部顶层目录、
`probeLayout` 对裸树形态返回 `plans` 而对手工排除目录返回 `null`、
逐局 `plan_trace.json` 不被当树、`plan.c1.json` 这类无名形态不产出 `label`、
**命名探针两处实现（`build-manifest` ↔ `serve`）逐目录一致**、serve 的发现面与索引自述逐 id 一致、
**模型轴**（`readHarnessModel` 读旁档 / r0 无旁档回落 author / 5 个模型各 12 棵 / 本代产出者与起草者两个身份都不丢 /
改动对既有数据集零波及 / 恰好 48 棵不一致）、**代际轴**（`gen<N>` 折进代际、同单元覆盖 r1/r2/r3、
相邻代 diff 算出 2 条）与 **`modelSplitKeys` 全库为空**。
`manifest.json` 的 `discovery` 段落把这一切写成数据（`indexed` / `contentProbe` / `unexpected` /
`missing` / `excluded` / `unindexed`），页面外也能一眼核对。

#### 2.4.1 根锚 run 目录：树不在 `battles/` 下，run 目录直接挂在数据集根下

`run-plan-mixed-batch.ts`（2026-11）的产物是：

```
output/mixed-batch-drift-t38/
  arm-c806d796ef42/
    plan.side0.json  plan.side1.json  summary.json  game-0001/…
```

它既没有 `portfolios/` / `plans/` / `battles/` 命名目录，内容探针又**故意不认**`plan.side*.json`（那是 run 归档，同一棵树会按对局出现几十次），于是整个数据集在侧栏里不存在。发现层为此增加第三个来源 `roots`：数据集根下一层若存在`<手臂>/plan.side*.json`，按 **battles** 布局收（`rootRunProbe` → `scanBattles`），不当裸树 plans。

这条判据排在内容探针之后，所以裸树形态仍然优先。只由 `scanBattles` 打开`battleRunDirs(..., { rootItself: true })`；默认不打开，否则 `measure/` 一类证据目录里的 run 会被当树重复索引。

同一批还有两种「单层手臂名」需要识别，白名单在 `newIterationArm`：`e` / `v`（frozen rerun 的 experiment / verify 臂）与 `arm-<hex>`、`arm-<NN>-<slug>`。`parseArm` 对它们返回 `null` 是正确的（既有词表不猜新名字），白名单只是把「目录名本身就是手臂标签」这一类直取。其余未知命名仍按原判据跳过，并计入重建日志的`N 个 plan.side*.json 的手臂名无法解析，已跳过`。

实测（2026-11-10 重建）：`a4-frozen-rerun-20261109` 从 0 棵变成 2 棵，`mixed-batch-drift-t38` / `mixed-batch-smoke-t38` 各 2 棵，`rule-ablation-a2-20261109` 6 棵。

数据集裁定表（`datasets.config.json`）同期登记了 17 个新形态目录：`route-*`、`strategy-discovery-*`、`composite-positive-*`、`rule-ablation-a2-*` 等（裸树或任意深度的 run 目录，均无 `plans/`）。反面登记同样保留：`cost-deduct-verify`、`mechanism-verify`、`l1-9-replay-dicespent-20261010` 这类自检与复算残留写入`exclude`，理由与既有裁定一致——它们与正式批次重复。

#### 2.4.2 自动发现覆盖不到的形态：用 §1.2 手动导入

2026-11-11 落地的 `decision-value-*` 三个目录全部落在 `discovery.unindexed`（原因都是「命名探针、内容探针与根锚 run 目录都未命中」）。逐个查过实际结构：

| 目录 | 实际结构 | 为什么不自动收 |
|---|---|---|
| `decision-value-counterfactual-20261110` | `<手臂>/portfolios/<模型>/<版本>/<单元>/plans/…`（`control-r1`、`shared-r0`、`treatment-r1` 各有 16–24 份计划） | 这是 portfolios 的**多层变体**，`scanPortfolios` 读的是 `<模型>/<版本>/<单元>/portfolios`；把它当数据集会得到 0 棵树，按「最深 plans 目录各自成集」又要拆成二十多个数据集 |
| `decision-value-rulekey-feedback` | `r5/_diag-ds-dangling/plans/general.r0.json` 等 4 份计划 | 计划在**深度 2**且中间目录以 `_` 开头；嵌套判定只看深度 1、且跳过 `_` 前缀（顶层 `_` 目录本就是「不索引」的约定） |
| `decision-value-condition-closure` | 报告、校验脚本与 `smoke-attempt-4/` 的 preflight | 整棵树里**没有计划文档**（实测 0 份），本来就没有可看的东西 |

第一、二类是**真实计划**但目录形态不在五档判定内。查看器为此提供 §1.2 的手动导入：把 `general.r0.json` 或整份 `portfolio.json` 拖到页面上即可查看，不需要重建索引。自作主张把它们加进自动发现会带来两个副作用——多层 portfolios 会碎成二十多个数据集，`_diag-*` 会把诊断产物混进正式批次——所以这里选择「不静默索引 + 明确的人工入口」。


---

## 3. 界面设计

```
┌───────────────────────────────────────────────────────────────────────────┐
│ GITCG 赛前决策树可视化   [数据集][模型][卡组][层][代][对比基准][并排对比]  │
│ [决策树|代际时间线|总览表] ☐原始id ☑理由 ☑代际变化 ☐只看变动 ☑规则命中次数 │
│ [过滤框]  (使用技能 84)(打出卡牌 391)(切换出战 42)…                       │
├──────────────┬────────────────────────────────────────────────────────────┤
│ 导航         │  ┌ 树头：层·代·路径 + 形态V1/V2 + 规则/意图/条件/阶段 + 战绩 + 脚本台账 ┐│
│ 数据集       │  │ 元信息：planId / parentPlanId / createdAt / author / …  ││
│  模型        │  ├ ①  赛前预测（胜率·预期轮数·置信度·关键威胁）            ││
│   卡组[d0s1-v2]│ ├ ①b 实战证据（战绩/胜率/覆盖率/兜底率 + 命中 Top）      ││
│    Single    │  ├ ①c 锚点断言（killMath/comboLines × 牌表 × 卡面事实表） ││
│     r0 V2    │  ├ ①d 测量读数（arena BT 评级 / gate 采纳裁决 / select）  ││
│     r1 V2    │  ├ ②  开局与选牌（出战/换牌/重掷/selectCard + 双方牌组）  ││
│     r2 V2    │  ├ ③  意图网（V2 才有：入口仲裁 + 意图图 + 逐意图卡 + 诊断）││
│              │  ├ ③a 脚本台账（有脚本面才出现：口径/汇总/逐意图/逐步）    ││
│   卡组[d0s1-v1]│ ├ ③b 阶段闸（phases；V2 里可与意图网并存）             ││
│     r0 V1 …  │  ├ ④  全局规则链（序号脊柱，priority 升序即求值序）       ││
│              │  ├ ④b 计划旗标链（用了旗标才出现）                       ││
│ 图例         │  ├ ⑤  冗余模式（六指标一行式 + 代际 delta + 可展开明细）  ││
│              │  ├ ⑥  兜底                                               ││
│              │  └ ⑦  执行期组合链（Single 前置 + General，折叠）         ││
└──────────────┴────────────────────────────────────────────────────────────┘
```

（树头往下依次：`① 赛前预测` → `①b 实战证据` → `①c 锚点断言` → `①d 测量读数`
→ `② 开局与选牌` → `③ 意图网` → `③a 脚本台账` → `③b 阶段闸` → `④ 全局规则链` → `④b 计划旗标链`
→ `⑤ 冗余模式` → `⑥ 兜底` → `⑦ 执行期组合链`。`①b`/`①c`/`①d` 三块在数据缺失时
各走自己的「无此读数」降级分支，**不占位、不报 0**；`③a` 同理——**没有脚本面的树整节不渲染**。）

并排对比时（`cmp=`）右窗格顶部再插入一个 `⓪ 变更（右 ← 左）`，与单树视图的
`⓪` 完全同源。

### 3.1 四个核心转换

**(1) 结构 → 树。** 顶层按 GamePlanV1 的字段含义分段（预测 / 开局 / 阶段 / 全局链 /
冗余模式 / 兜底），全局链用「序号脊柱 + 圆点」表现「自上而下、首个全真者胜出」：
圆点里是实际的 `priority` 数值，所以「哪条先被看」一眼可见。规则链与阶段闸的
层级关系直接对应 `rule-chain.ts` 的求值顺序。

**(2) 机器字段 → 人话。** 每个字段路径都有中文标签与类别：

| 原始 | 渲染 |
|---|---|
| `self.active.hp <= 7` | `我方出战 HP ≤ 7` |
| `dice.cryo+omni >= 3` | `冰骰 + 万能骰（元素费用标准写法）≥ 3` |
| `hand.hasCard.331102 == true` | `手牌有「粉碎之冰」= 是` |
| `self.characters.1104.energy >= 3` | `我方「重云」充能 ≥ 3` |
| `opp.threat.lethalP >= 0.5` | `对手一击斩杀概率 ≥ 0.5` |
| `value: "$self.active.maxEnergy"` | `同场 我方出战 充能上限`（虚线 chip = 动态引用） |
| `then.card_def_id: 333002` | `打出卡牌「仙跳墙」` + 修饰标签 `需击倒` / `伤害 ≥ N` |
| `then.skill_def_id: 11042` | `使用技能 重华叠霜 元素战技` |
| `{"anyOf":[冰骰+万能≥3, 风骰+万能≥3, 水骰+万能≥3]}` | `任一(冰骰 + 万能骰 ≥ 3 或 风骰 + 万能骰 ≥ 3 或 水骰 + 万能骰 ≥ 3)` |
| `plan.flag.cyno_in == true` | `本局旗标「cyno_in」已置位（跨回合持久）` |
| `plan.turnFlag.fervor == true` | `本回合旗标「fervor」已置位（回合切换清零）` |
| `self.skillUsedThisTurn.elemental_skill == true` | `本回合已用过元素战技` |
| `self.cardPlayedThisTurn.332006 == true` | `本回合已打出「换班时间」` |
| `opponent.active.hasStatus.111042 == true` | `对手出战带有状态「重华叠霜领域」` |
| `self.active.equipped.weapon == true` | `我方出战装备了 武器` |
| `self.active.shield >= 3` | `我方出战护盾值 ≥ 3` |
| `then.sets / then.setsTurn`（规则副作用） | 规则卡底部 `SETS 本局旗标 fervor` / `本回合旗标 fervor` |

条件 chip 按字段类别着色（流程 / 我方 / 对手 / 骰子 / 手牌 / 场面 / 威胁），
左侧图例常驻。**「显示原始 id」**开关会把 `重云` 变回 `重云(1104)`，方便与原始 JSON 对照。

牌组也被解码：`deckCode` 经分享码字表还原成 3 张角色 + 30 张行动牌，
侧栏与下拉框直接显示「卡组 0 · 重云/雷电将军/申鹤」，Single 层显示其对手三张角色。

**(3) 各代 → 变化。** 见下一节（3.2）——**从 r1 起自动标记变动**，不需要手工选基准。

**(4) 单树 → 实际生效链。** 因为「层主序优先于 priority」是个反直觉但决定性的行为，
查看器在 Single 层额外折叠渲染 **⑦ 执行期组合链**：把该单元的 Single 树与
General（同代）按 `rule-chain.ts` 的真实顺序拼成一条 81 条（示例）的链，
每条规则标注它来自哪一层的哪个阶段/全局段。这是「我看到的这棵树，实际跑起来
会不会被 General 抢答」的唯一可靠答案。

### 3.2 代际变动标记（从 r1 起自动）

**默认零操作**：看 r1 就是 `r1 ← r0`，看 r2 就是 `r2 ← r1`，看 rN 就是 `rN ← r(N-1)`。
r0 是首代、没有上一代，不标变动。「对比基准」下拉保留三态供覆盖：
`自动（上一代）`（默认）/ `关闭` / `对比 rK`（手动指定）。切换代时手动基准若不再适用会自动回落。

**五类标记**（规则身份 = `when` 多重集 + `then` 逐字；理由与 priority 不参与身份）：

| 标记 | 含义 | 依据 |
|---|---|---|
| ＋ 新增 | 上一代没有这条规则 | — |
| ~ 修改 | **同一条规则被改写** | `then` 逐字相同（最可信），或 `action_case` 同且条件 Jaccard ≥ 0.5 |
| − 删除 | 上一代有、本代没有 | — |
| ✎ 仅理由 | 条件与动作逐字相同，只有 `reason` 变了 | — |
| ≠ 仅 priority | 条件与动作逐字相同，只有 `priority` 变了（求值次序变化） | — |

关键是 **~ 修改** 这一级：朴素的逐字 diff 会把「条件被收紧」报成「删一条 + 加一条」，
看不出是同一策略的微调。改写识别出来之后，卡片上直接给出**条件集合差**与**字段级旧→新**：

```
~ 修改   WHEN [我方出战 HP ≤ 8] [剩余骰子总数 ≥ 3] [冰骰+万能 ≥ 3]
              ↑ 绿色＝本代新增条件        ↑ 红色删除线＝本代删除的条件
         THEN 使用技能 云开星落 元素爆发 需要击倒
         ── 改写明细 ───────────────────────────────────────────
         priority 60 → 62   理由旧：~~对手血 ≤7 时爆发~~   理由新：对手血 ≤8 时爆发
```

同时落地在三处：

- **⓪ 本代变更面板**（默认展开，树的最上方）：`＋新增 / ~修改 / −删除 / ✎仅理由 / ≠仅priority / =未变`
  六项计数 + 开局变动数，配「只看变动」开关与分组跳转；正文按 **全局规则链 / 各阶段 / 开局**
  分组逐条列出新增、修改（含明细）、删除。
- **规则卡上的标记**：`~修改` 徽章 + 左色条 + 条件增删色 + 改写明细行；
  连**上一代的文本也进检索面**，按旧卡名/旧阈值搜索照样能匹配到被改写的规则。
- **侧栏与总览**：侧栏每代旁挂 `+2 ~1 −1` 小徽章；总览明细表新增「变动项」列，
  代际演进矩阵仍给规则条数与 Δ。

**只看变动**：顶部勾选框或面板按钮，隐藏未变动的规则（`data-changed !== 1`），
一屏只剩本代动过的东西——r1 实测 39 张卡里留下 4 张。

**代际时间线**（新视图，顶部第三个页签）：把当前 (模型/卡组/层) 的 `r0 → r1 → … → rN`
串成一条链，每步一个折叠块，块头是该步的计数，块内是完整变更清单，并附该步的
六项冗余指标 delta。用来一次看完「这条策略几代下来是怎么演化的」，而不必一代一代点。

> 判据单一来源：`matchChains` / `ruleDelta` / `diffPlans` 都定义在 `viewer.js`，
> 索引生成脚本 `build-manifest.mjs` 直接 `import` 它们把「相邻代变动摘要」写进
> `manifest.json`（`t.changeSummary`），因此侧栏/总览的数字与点进去看到的明细
> 必然同源同口径。`smoke.mjs` 对全部 88 棵非首代树做「索引摘要 ↔ 现算」逐一核对。

### 3.3 静态诊断：遮蔽（不可达规则）

按引擎真实的求值顺序（层内 `priority` 升序、同 priority 保原顺序）扫描：
若存在前序规则 `i` 使 `conditions(i) ⊆ conditions(j)`（i 的条件更宽），
则 j 永远轮不到——**凡匹配到 j 的，i 必然也已匹配到**。`when` 为空的恒真规则会遮蔽其后全部规则。

匹配到的那条灰化 + 「遮蔽」徽章 + 注明被第几条挡住。当前 156 棵树里，
这个纯静态检查共报出 **316 条不可达规则 / 80 棵树**，典型形态是
「低 priority 的宽条件规则吞掉紧随其后的具体规则」：

```
#30  WHEN [剩余骰子总数 ≥ 3]                     priority 60   ← 宽
#31  WHEN [剩余骰子总数 ≥ 3] [手牌数 ≥ 2] …       priority 62   ← 被 #30 吞掉，永不生效
```

这类「写了但永不生效」的规则人读 JSON 极难发现（要跨 30 条规则做条件集包含判断），
机器一眼可判。

> 判定是保守的纯语法包含（同字段、同算子、同值才算同一条件），不判断字段间的
> 蕴含关系；报「遮蔽」即可信，未报不代表一定可达。判定顺序必须用求值序而非
> 数组序——产物里两者并不一致（实测有棵树的 `priority 88` 排在 `65.5` 之前），
> 按数组序会给出方向相反的假阳性，`smoke.mjs` 为此留了回归用例。

### 3.4 计划旗标链（④b，F1）

只在**该树真的用了旗标**时出现。把每条规则的 `sets`/`setsTurn`（写侧）与 when 里的
`plan.flag.*` / `plan.turnFlag.*`（读侧）配对，指出三类死链：

| 告警 | 含义 |
|---|---|
| **写了没人读** | 写侧死链尾——设置后本树内没有任何条件读它（seq-fields 实验 H2′ 要消的就是它） |
| **读了没人写** | 该条件在本树内恒假，依赖它的规则永不触发 |
| **作用域不匹配** | 同名旗标一处写 game 作用域、一处读 turn 作用域（turn 每回合清零，不能当跨回合计数器） |

实测在 `seq-fields-ab-20260915` 的 `蟹赛 · on` 上直接抓到 **`cyno_in` 写了没人读**——
正是第二轮 DESIGN 里点名的那个死链尾。读侧出现在 anyOf 组内也算（递归识别）。

> 判定边界与 `validate.ts` 一致：只看本棵树。portfolio 的另一层（Single/General）
> 可能设置或读取同名旗标，故跨层同名不计入死链，界面上有注明。

### 3.5 冗余模式面板（pattern-stats）

树视图 **⑤ 冗余模式** 直接把 `pattern-stats.ts` 的判据摊开（设计文档 §2.1），
回答「这棵树里有多少写了但不产生信息的规则」，并回答「压缩提示词这一代到底
起没起作用」（与「对比基准」的代际 delta）。**判据唯一来源是那个 TS 纯函数**：
前端只做取值、阈值与 delta，不重写任何判据（见 §4.1 的数据流）。

**六指标一行式摘要**（数字为 0 的项灰显）：

| 指标 | 口径（与 `pattern-stats.ts` 一致） |
|---|---|
| 跨 scope 复制 | 同一 `when + then` 逐字出现在 ≥2 个 scope 的**组数**与**多余副本数**（含子集对 P1b 计数）；括号里附 hoist 候选数 |
| 克隆家族 | `cloneKey`（挖空 defId / hasCard / 数值槽位）家族数、成员覆盖 % 与「成员/总规则」、最大族规模 |
| id 冗余 | `then.skill_def_id` 已钉死技能持有者却仍写 `self.active.defId`、`then.card_def_id` 已钉死卡却仍写 `hand.hasCard.X` 的条数（纯删零风险） |
| 零信息骰子闸 | `dice.total >= 1` 作为唯一 dice 闸的条数 + 单规则 ≥2 个 dice 闸的条数 |
| mulligan 空键 | keep/toss 同时出现且其一为 `{}` 的条数 |
| reason 体量 | 总字符数 / 每规则字符数 / 占树 JSON 字节比 |

**可展开明细**（原生 `<details>`，打印时强制展开）：
- **克隆家族 Top 5**：每族 `×N` + 成员 `ruleRef` 小标签（`global:5` / `phase:early_game:22`，
  超 8 个折叠成 `+N`）+ 被挖空的槽位标签（如 `hand.hasCard.<id>, then.card_def_id`）；
- **hoist 候选**：出现在**全部阶段**且 when 逐字相同的保守候选组（是否 hoist 由模型在
  verdict 里决定，统计层只列）；
- **全量统计与 issues 文案** → `pattern-stats.json`（同目录静态文件，点开即原始 JSON）。

**代际 delta**：勾选「对比基准」且两代都有统计时，面板多出一行
`较基准 r1`：六指标逐项 `r1 值 → 当前值（±Δ）`，**下降标绿、上升标红、不变灰**，
并在行尾给 `N 项下降 / M 项上升`。这是验证压缩提示词是否生效的核心读数——
例如 `reason 体量 3889 → 3200（-689）` 与 `克隆家族 45.1% → 38.0%（-7.1pt）`。

**侧栏 / 总览徽章**：每棵树的克隆家族覆盖率 ≥40% 标黄、≥55% 标红
（常量 `CLONE_COVERAGE_WARN` / `CLONE_COVERAGE_BAD` 在 `viewer.js` 顶部，改一处即全站生效），
<40% 灰显；侧栏每个「代」按钮、总览明细表的「克隆覆盖」列、树头徽章都显示它。

当前两个锦标赛 132 棵树的合计：克隆家族覆盖 **3583/7943 = 45.1%**，
96 棵树存在跨 scope 逐字复制——这与 `pnpm run plan:pattern-stats` 的全语料
对账（327 棵树 cloneCoverageRate ≈ 40.4%）同量级，说明查看器取数与 CLI 同源。

### 3.6 总览表视图

三段表格回答「各模型各代」的横向问题：

- **代际演进矩阵**：行 = 模型 × 卡组 × 层，列 = r0/r1/r2…，
  格内 = 全局规则条数 + 相对上一代的 Δ（绿增红减）。膨胀 / 修剪的趋势一屏看完。
- **明细表**：18 列（模型 / 卡组 / 层 / 代 / **形态** / 规则 / 条件 / 阶段 / **意图** /
  **实战胜率** / **实战局数** / **克隆覆盖** / Δ规则 / **变动项** / 动作构成 mini-bar /
  自估胜率 / Elo μ / 胜平负 / 兜底），点表头排序，点行进入决策树视图。
  「变动项」列给出该代相对上一代的 `+新增 ~修改 −删除 ✎仅理由 ≠仅priority`（读自 manifest 的
  `changeSummary`，见 §3.2），r0 显示 `—`。「实战胜率 / 局数」来自 §3.8 的实战证据，
  没有跑到过的树显示 `—`（**不是 0**）。
- **冗余模式聚合**：每桶（模型 × 卡组 × 层）一行，跨代合计：树数 / 规则 / 跨 scope 多余副本 /
  子集对 / 克隆覆盖（均值口径 = 合计成员 ÷ 合计规则）/ 最大家族 / id 冗余 / 骰子闸 /
  mulligan / reason 字符 / 字符每规则。纯前端聚合（数据已在 manifest 里），不额外读盘。

Elo 与战绩来自锦标赛的 `ratings/`，所以「这一代更小」和「这一代更强」
可以并排看。

### 3.7 意图网视图（GamePlanV2）

**为什么必须单独设计一套**：V1 的读法是「一条链自上而下、首个全真者胜出」，
序号脊柱就够了；V2 里 `intents[]` **顺序不带含义**，谁先激活由 `entry_priority` 决定、
谁接谁由 `next` 边决定。只把意图摊平成一列会丢掉整个骨架，所以 `③` 段整体换形：

```
③ 意图网（intents · GamePlanV2）   4 个意图 · 8 条声明边 · 9 条局部规则
├ 较上一代：4 个意图 → 4 个意图   ＋0 ~3 −0 · 边 +0 ~0 −0     ← 意图网级差异
├ 入口仲裁带      #1 2150 求生 lethal_defense  WHEN 对手可一击斩杀…  →  4 条局部规则 · 1 条出边
│                 #2 2100 爆发 burst_now       WHEN 我方出战充能 ≥ 上限 …
│                 #3 1900 转化 freeze_window   WHEN 对手出战附着元素 = cryo ∧ …
│                 #4 1800 转轴 pivot_burst     WHEN 任一(重云充能 ≥ 上限 或 早柚充能 ≥ 上限)
├ 意图图（SVG）   分层 = 入口在第 0 列，沿声明边首次触达往右；边标 priority，虚线 = 遮蔽/未闭合
│                 节点右上角 `脚本 N ↻`（有脚本的意图才画；`↻` = `after_exhausted: "restart"`）
├ 诊断行         有效入口 / 入口被遮蔽 / 机械不可达 / 边未闭合 / 边被恒真遮蔽 / 孤立意图 / 无出口
└ 意图卡 × N      ENTRY（entry_when）/ SCRIPT（有脚本时才有：步序列 + 策略 + 步级命中徽章）/
                  RULES（局部链，带「意图 <id>」层标）/
                  WINDOW（success·fail·interrupt + horizon 动作数闸）/ EXITS（→ 目标 @priority + WHEN）
```

三个刻意的设计决定：

1. **入口仲裁带排在意图卡之前**。「谁先被求值」是 V2 的第一性问题，先给答案再给细节；
   被恒真入口遮蔽的意图在这里直接标出来，不必翻到诊断行。
2. **判据与 `plan:mesh-stats` 的 §6.2 逐字同一口径**，不另起一套：
   `E_eff := {非恒真入口} ∪ {恒真族里 entry_priority 最高者}`；
   可达性 = 从 `E_eff` 沿**全部**声明边做闭包（过近似，保证**零假阳性**）；
   「恒真边遮蔽」= 同源存在**更高优先级的恒真边**。
   条件之间的蕴含/互斥**一律不判定**——判不了的落 unknown，UI 上不出现「死边」措辞。
3. **诊断行把三类「没被激活」分开数**：入口被遮蔽 / 机械不可达 / 边被遮蔽。
   三者成因完全不同（校验 #4、图论不可达、优先级遮蔽），合成一个数字就没法行动了。
   另配「孤立意图」与「无出口意图」两条弱提示——后者可能是有意的终态，故只作信息。

意图图是 SVG，节点可点（滚到对应意图卡），边与节点都带 `<title>` 全文。
分层与尺寸各踩过一个坑，都写进了代码注释与回归断言：

**① 分层：入口不能全塞进第 0 列，回边不能把层数推爆。** V2 的意图几乎个个带 `entry_when`
（都是合法入口），若把它们都当种子，BFS 首次触达时目标早已在第 0 层，整张图就塌成一列
（实测 `d0s1-v2` 的 4 个意图全在第 0 层）。反过来，最长路径分层在有环图上不收敛
（`burst_now → pivot_burst → burst_now`）。故走**带「栈上即回边」判定的 DFS 下降**：
只在目标不在当前 DFS 栈上时推进一层，环被就地剪掉、深度自然收敛，边照画。
结果是「按入口优先级展开的有向无环骨架」——`lethal_defense → burst_now → pivot_burst → freeze_window`
正好四列。完全没有声明边的树（如 `mesh-v2-p2` 的几个 smoke 产物）保持单列，
图例会点明「本树没有声明边，全部意图都是独立入口」。

**② 尺寸：只缩不放。** `width:100%` 在这里是错的——`viewBox` 一旦被拉伸到容器宽，
高度会按比例成倍膨胀：实测 206×304 的竖条在 1374px 窗格里被铺成 **1374×2028 px** 的巨幅。
现在按 `width: <viewBox 原生宽>px` + `max-width: max(100%, min(原生宽, 720px))` 三态处理：

| 窗格 vs 图 | 行为 |
|---|---|
| 窗格更宽 | 按**原生尺寸**显示（`d0s1-v2 r2` 是 962×82，就画 962×82，不放大） |
| 窗格更窄 | 跟着缩，`height:auto` 保持比例 |
| 窗格 < 720px | 兜住 720px 可读下限，超出部分由 `.mesh-graph` 横向滚动接住（而不是把 12px 的节点文字缩成蚂蚁） |

回归断言直接量 `svg.getBoundingClientRect()` 与 `viewBox`：**渲染宽高不得超出原生值**
（`意图图不超出原生宽度` / `意图图高度与原生一致`），外加「列数 ≥ 2」「行数 ≤ 4」，
再加一个 900px 窄窗场景确认走的是滚动而不是压缩。顺带修了检查器本身的一个盲点：
越界判定原先只放过「自身可滚动」的容器，于是 `.mesh-graph` 里的 SVG 子元素被误报——
现在显式放过 `SCROLL_REGIONS`（`.ov-wrap` / `.mesh-graph`），而**不是**「任意祖先
`overflow ≠ visible` 就跳过」——`.tree` 本身就是 `overflow:hidden`，那样会让整块树体的
越界检查变成空跑。

### 3.8 实战证据（①b，battles run 归档）

静态规则链回答「写了什么」，`summary.json` 回答「跑起来发生了什么」，两者互补。
有 run 归档的数据集会按 **planId** 把 run 读数挂回树（`battles/`+`batches/` 之外，
`arena/` `tournament/` 一类**内容发现**的 run 根同样收，见 §1.2 的布局说明）：

- **①b 面板**：战绩 / 胜率 / 局数 / 平均轮数 / 覆盖率 / 兜底率，外加
  `perRuleHits` Top12 与 `thenMiss` Top10（后者 = 条件匹配到但动作没匹配上，死规则信号）。
- **规则卡匹配徽章**：每条规则右上角「⚡ N 次匹配」。键就是 `rule-key.ts` 的归因键
  （`global:<p>` / `phase:<id>:<p>` / `intent:<id>:global:<p>` / `intent:<id>:script:<k>`（脚本步，
  `k` = 步序，0-based）/ `opening:0`），
  viewer 里 `ruleHitKey()` **只复刻格式、不产生键**。
- **没有证据 ≠ 0 次匹配**：没跑到过的树整个 ①b 面板走「没有跑到过」分支、规则卡不显示徽章；
  跑到过但某条规则 0 次匹配才显示灰色的 `0 次命中`（虚线徽章）。这个区分是刻意的。
- 顶部勾选框 **「规则匹配次数」** 可整体关掉（`state.showHits`），给静态阅读让路。

### 3.9 锚点断言（①c，author-anchor-check）

`plan:author --anchor` 是**两阶段**起草：先让模型写一份策略锚点（killMath 斩杀线 /
comboLines 连击线的**数值断言**），机检（`cli/author-anchor-check.ts`）把它们与牌表、
卡面事实表对账，通过后才带着锚点起草计划树。旁档落
`<planFile>.anchor-assertions.json`，`plan:batch` 另归档为
`plan.sideN.anchor-assertions.json`（两种形态查看器都认，`readAnchorSidecar()` 探测）。

与 ①b 实战证据的分工：①b 是「跑过才知道」，①c 是「写的时候就该对」。

面板内容（**旁档是增量演进的**，缺键按「该产物产出时还没有这个通道」处理，**不按 0/无处理**）：

| 块 | 字段 | 读法 |
|---|---|---|
| 头部 | `version` / `gameVersion` / `attempts` / `checkedAt` | `attempts` 是锚点阶段总尝试次数（首轮即过 = 1）——增量键 |
| 首轮合规账 | `firstAttemptIssues[]` | 首轮失败的 `{path, category, message}`；`category` 走中文词表（缺数值 / 费用不符 / 伤害超余量 / 反应加成不符 / …）。**无此键 ⇒ 显示 n/a**，不是「首轮即过」 |
| 斩杀线 | `killMath[]`：`characterDefId` / `skillType` / `skillDefId`(P5) / `damage` / `killsHp`(P9) / `costAssertion` / `source` / `status` / `detail` | 每行一个 `status` 徽章（通过 / 问题 / 未校核） |
| 三腿（P7） | `legs: {cost, damage, prereq}` | `ok`/`issue`/`unchecked`/**`absent` = 该腿输入字段没写，不是核对失败**；`prereq` 腿另有三值 `controlled`/`free-text`/`absent` |
| 判据快照（P7） | `basis: {variantDefIds, baseSums, threshold, verdict}` | 只做诊断、不参与判定。卡面数据跨版本漂移时（同一 defId 的 Σ 段由 2 变 1）用它区分「模型改错」与「真值变了」 |
| 受控 prereq（P3） | `prereq: {controlled, reaction, auraOnTarget, bonusPerInstance, expectedBonus, bonusUpperBound, reachable, extraConditions}` | 只有**受控** prereq 才旁路超余量的 `damage`，自由文本不再旁路；`bonusUpperBound` 是「两个参与元素各自作为触发元素」的表值 max——declared 落在区间内属静态不可判 |
| 连击线 | `comboLines[]`：`name` / `earliestRound` / `requiredCardDefIds` / `diceNeeded` / `status` | |
| warning（非阻断） | `warnings[]`：覆盖度缺失 / 来源名不符 / 反应附着不可达 / 反应加成未核实 | **不进重试、不进首轮合规账**；`warnings === undefined` 显示「该旁档产出时还没有 warning 通道（n/a）」 |
| 未校核 | `unchecked[]` | 降级放行的条目，**不是错误** |
| 联动（P10） | `linkage: {entries[], totals, notes}` | 锚点 ↔ 树数值联动**读数**：逐条 killMath 列出树里引用同一技能的规则键（`skill_def_id` 精确 → `skill_type` + `when.self.active.defId` 角色兜底）、这些规则的 `damage_min`/`kills`/`when` 闸摘要，以及 `totals.adoptionRate`。**`adopted=false` 不是错误**——策略有权不用某个锚点斩杀线；`adoptionRate = null`（无条目）不得读作 0% |

`anchor-exp-v40` 是全库唯一「45 份 `.anchor.json` 但 0 份断言旁档」的**退化现场**，
正好用来验证「缺档 ⇒ 一行说明」这条降级路径。

### 3.10 测量读数（①d / 总览，protocol v3 家族）

`plan:arena`（BT 测量器）/ `plan:gate`（配对胜率闸）/ `plan:select`（best-of-K 选择器）
落 `arena-report.json` / `gate-report.json` / `select-report.json`；
`scripts/ops/plan-iterate.ts` 落 `<out>/summary.json`。这些与决策树是**两份独立 JSON**，
唯一机械联系是 **`planId`**（内容 hash）——树改了而报告没重跑就会对不上。
build 期 `collectReadings()` 扫一次全 `output/` 根（**不是**逐数据集扫：arena 的候选
经常引用别的数据集的树，按目录扫会一条都连不上），再按 `planId` 挂到树上。

**①d 逐树面板**：

- **竞技场**：BT 评级（θ / SE / Elo，`se === null` 显示「n/a（不可识别）」而**不是 0**）、
  节点胜率（0.5 记分） / 局数 / 平局率 / stall 占比；逐条 `contrasts[]` 给
  `ΔWR` + 95% CI + `MDE80`（> 20pp 标黄：分辨 15–20pp 需 n ≥ 176/方向）+ 功效；
  可展开逐配对读数（`decisive = 0 ⇒ ΔWR 为 null`，**不得读作 0%**）。
- **配对胜率闸**：**采纳决策读 `adoptionBlocked`，不是 `verdict`**——
  `reject` / `no-op` / 守卫 inconclusive 阻止；**普通 inconclusive 放行但留痕**
  （`adoptionNote`）。同时标出 `meanDiffPp`（0.5 记分制）与 `equivDeltaWrPp`（= 2×，ΔWR 尺度）两个口径。
- **选择器**：排名 / 零收益率 / 胜率 / 施放次数；`noopShare === null` 显示
  「n/a（未测出，不得读作 0%）」，`casts < 20` / `noopShare === null` 一律排最后。

> **尺度纪律（F10 勘误，2026-09-19）——本查看器最硬的一条读数护栏。**
> 2026-09-19 之前的 `arena-report.json`（**全库现存 22 份无一例外**）的
> `contrasts[].deltaWRpp` / `ci95` 是**半尺度**，且没有 `ci95Method` 字段。
> 所以逐条对比读数**绝不裸显示存储值**：一律取 `deltaLogit` + `seLogit` 现算
> 全尺度 `(2σ(Δθ)−1)·100` 与 logistic 反变换端点，并打
> **「legacy 半尺度（已重算）」** 徽章（tooltip 里给出原存储值）。
> 连 `deltaLogit` 都没有的更早形态才回落到存储值，并改打
> **「legacy 半尺度（未重算：无 deltaLogit）」** 警示。
> `contrastReadingOf()` 是纯函数，`smoke.mjs` 用真实样本钉住
> （`deltaLogit=0.60077…` ⇒ `+29.167pp`，而存储值是 `14.583`）。

**总览页数据集级块**：报告清单（路径 / 类型 / 能按 planId 连上的树数 / 备注）
+ plan-iterate 的逐轮读数（逐臂覆盖率 / 兜底率 / 平均轮数 + 臂对臂胜负）。
**anchor 模式的 `summary.json` 里没有任何 `planId`/`planFile`**（逐臂按
`<model>|<arm>` 聚合了全部卡组），所以只能数据集级显示——面板上明确标注
「读数不可逐树连接」，绝不假装能挂到某棵树上。

### 3.11 并排对比（三种口径）

「并排对比」下拉给出三类基准，右窗格**顶部都会追加一个「左 → 右」差异面板**
（口径与 `⓪` 完全一致，含意图网与开局变动）：

| 选项 | 用途 | 例子 |
|---|---|---|
| `⇄ 与 V2 形态并排（同 <代> · <单元>）` | **mesh-v2-\* 实验的核心对照**：同一套牌同一侧位的 V1 树 vs V2 树 | `d0s1-v2 r2` vs `d0s1-v1 r2` |
| `⇄ 与 <单元> 并排（同 <代>）` | 同代同层的**兄弟单元**：手臂 A/B、各卡组、各侧位 | `on` vs `off`（seq-fields 的 H2′ 实验） |
| `与 <模型> 并排` | 同代另一个**模型** | `deepseek-flash` vs `qwen3.8-max-0902` |

形态对（V1↔V2）由 build 期算好的 `ds.formPairs` 给出，键 = `formBase|layer|label|gen`，
其中 `formBase` = 单元名去掉尾部 `-v1`/`-v2`（`d0s1-v2` → `d0s1`）；**只有两侧都在才算一对**，
不硬凑。同代对比时 `⓪` 面板的标题会写成「`<右单元> r2 ← <左单元> r2`」，`r0 ← r0` 没有信息量。

### 3.12 其它

- **代际变动**：默认「自动（上一代）」，详见 §3.2；顶部「只看变动」可一键滤掉未变动的规则。
- **「起草 X」徽章**：只在 `tree.authorModel`（= 树正文的 `plan.author`，**r0 起草者**）
  与 `tree.model`（**本代产出模型**）**不同**时出现在树头，虚线边 + tooltip 写明两个身份的来源。
  典型现场：`offpolicy-reflect-probe-20261011` 的树侧栏归 `glm-5.3`、正文却写 `author: deepseek-flash`
  （r0 由 deepseek-flash 起草、本代由 glm-5.3 反思）——不发徽章的话这是自相矛盾的观感。口径见 §2.4/§6.5。
- **过滤**：文本框对字段 / 卡名 / 理由 / priority 做子串过滤；
  动作类别按钮（使用技能 / 打出卡牌 / …）做类型筛选。
- **图标**：`☐ 显示原始 id` 旁边没有开关——图标随资产可用性自动出现
  （manifest.assets 里登记了哪些 defId 有卡面），缺资产时**完全不渲染 `<img>`**，不留破图。
- **hash 路由**：`#view=tree&ds=…&model=…&unit=d0s1-v2&layer=single&gen=r2&base=r1&cmp=form%3A…`
  可收藏、可分享到具体某棵树某一代某一次对比。`cmp` 三种前缀：`form:` / `unit:` / `<模型名>`。
- **选中态必须落在真实存在的树上**（`alignSelection()`，踩坑记录）：层键是
  `<layer>` 或 `<layer>|<label>`，而 `plans` 布局里同一个单元**几乎每一层都带 label**
  （`general|ds.d0`、`general|balanced.ds.d0`…），`findTree` 又要求 label 逐字段相等。
  于是「切数据集/切模型/切卡组后把层重置成裸 `general`、label 置 null」会一个都选不中，
  主面板直接报「未找到匹配的决策树，请检查上方选择。」——实测 41 个数据集里 **29 个**
  中招（`skillboost-ab-20260924` 从顶部「数据集」下拉切过去必然空面板）。
  现在四处入口（数据集 / 模型 / 卡组切换、init 读 hash）统一走 `alignSelection()`：
  当前层/代只要仍真实存在就保留，否则回落到该单元的第一棵树；hash 指向已删的层也不会
  停在错误面板。**纯选中态归一，不动渲染与判定。**
- **打印**：`@media print` 会隐藏顶栏与侧栏、强制展开所有分区，可直接出 PDF。

### 3.13 环境随机段（⑦，B7-a）

计划的 `chance` 段回答「随机结果到来之后怎么分支、各支的收益是多少」。查看器把这段结构渲染成缩进树，位置在 ④c 顶层决策面之后、⑤ 冗余模式之前，DOM 标记`section[data-section="chance"]`。

三类节点各有一种标记：

| 节点 | 页面标记 | 附带读数 |
|---|---|---|
| `chance` | 「环境事件」 | 事件种类（掷骰 / 抽牌 / 回合首位玩家）、模型标识与版本、抽牌的目标牌与张数；每条分支一行 `p = NN.NN%`，无条件兜底标「无条件（兜底）」 |
| `decision` | 「候选择高」 | 候选数、`tieOrder`（并列裁决顺序） |
| `leaf` | 「收益端点」 | 来源（终局记分 / 引擎事实 / 作者先验）；终局记分给出 胜/平/负 三项，引擎事实给出事实名，先验给出数值 |

分支与候选的条件用计划同一套封闭字段词表渲染（与规则卡的 `WHEN` 同一套 chip）。树头另有一个「环境随机段 N 节点」徽章，悬停显示节点/分支/叶子计数、最大深度、事件集合与叶子来源集合。徽章读 `tree.chanceSummary`（索引期算好），所以老索引或没有 `chance` 段的树不会出现它。

**页面不重算期望值。** EV 依赖执行期的公开状态（骰池、牌表剩余副本、座位事实），索引层没有这些输入；按结构硬算会得到看似精确的错数。页面上写的是作者声明的精确模型读数，与 `chance-node.ts` 的 `evaluateChanceValue` 的口径区分开。

没有 `plan.chance` 的树整节不渲染，不占位、不写「0 个节点」。

---

## 4. 实现要点

### 4.1 三层产物与数据流

```
scripts/plan-tree-viewer/          # 源码（提交进仓库）
  index.html  viewer.css  viewer.js
  build-manifest.mjs  serve.mjs  smoke.mjs  check-layout.mjs
  pattern-stats-export.ts          # TS 桥接：调 pattern-stats.ts 的纯函数（gnx/tsx 跑）
  script-ledger-export.ts          # TS 桥接：读 intents[].script + plan_trace*.json → 脚本台账（gnx/tsx 跑）
output/_viewer/                    # 生成物（output/ 已被 .gitignore 忽略）
  manifest.json   ~435KB  树摘要 + 评分 + 单位标签 + 每棵树 stats 摘要（不含规则正文）
  pattern-stats.json ~1.3MB  逐树全量统计（含 issues 英文文案）+ compact 视图 + 增量记账
  script-ledger.json ~28KB  PlanTreeScriptLedgerV1：逐树 CompactScriptLedger（事件桶 + 三个比率 + 逐步读数）+ 增量记账；无脚本面的树只记进 source 计数，不进 trees
  evidence.json    ~1MB  逐规则命中/落空表（按 planId；①b 与规则卡徽章用）
  batch-readings.json ~30KB  L1 批次（§5）：`byPlanId[planId] = {runReading?, reflection?}`——
                            run 级 summary 读数（seatPairs / perSeat / perRuleThenMissBudget）+ trace 条目录像
                            + 反思产物（replay-report 的 resultClaims / reflection 的 ruleVerdicts / 强度闸 gate-report 的裁决与 rounds）。
                            **只收录索引里真有的 planId**；与 evidence.json 一样按需拉一次、缺文件静默降级
  names.json       ~66KB  defId → [名称, 种类]
  share-id.json    ~10KB  分享码字表
  index.html  viewer.css  viewer.js   （从源码复制）
```

数据流（判据只有一个来源，前端只消费）：

```
src/runtime/plan-oneshot/pattern-stats.ts   collectPlanPatternStats(plan)   ← 判据唯一来源
        ▲  (import，tsx 直跑 TS 源码)
scripts/plan-tree-viewer/pattern-stats-export.ts       读 manifest 树清单 → 逐树调纯函数
        │  --prev 增量：relPath + mtime + size 未变的树直接复用旧结果
        │  判据指纹（sha256(pattern-stats.ts + rule-key.ts + 本脚本)）变了 ⇒ 缓存整批作废
        ▼
output/_viewer/pattern-stats.json        {version, source{judgement,computed,reused,failed}, trees{key→{stats,compact}}}
        │  build-manifest.mjs：mergeStatsIntoManifest()（纯函数，smoke 单测）
        ▼
output/_viewer/manifest.json             datasets[].trees[].stats = compact   +  manifest.stats 汇总
        │  fetch（浏览器）
        ▼
viewer.js  取值 / 阈值 / delta / 聚合（statsMetrics / statsDelta / cloneBadge / aggregateStats）
```

脚本台账是**并行的第二条链**（判据同样只在 TS 侧，前端只消费；形状见 `script-ledger.contract.md`）：

```
src/runtime/plan-oneshot/{game-plan-v2,game-plan-v1,intent-machine,mesh-stats,chain-stats,rule-key}.ts
        ▲  (import，tsx 直跑 TS 源码；这 6 个 + 桥接脚本自身 = 7 个判据文件，serve 侧同名常量 LEDGER_JUDGEMENT_FILES)
scripts/plan-tree-viewer/script-ledger-export.ts   读 manifest 树清单（只看 counts.scriptSteps/scriptIntents > 0 的树）
        │  --prev 增量：relPath + mtimeMs + size + traceSig 都未变 ⇒ 复用旧结果
        ▼
output/_viewer/script-ledger.json        {version, source{judgement,judgementFiles,computed,reused,skipped,failed,traces}, trees{key→{relPath,planId,mtimeMs,size,traceSig,compact|error}}}
        │  build-manifest.mjs：mergeLedgerIntoManifest()（纯函数，smoke 单测）
        ▼
output/_viewer/manifest.json             datasets[].trees[].scriptLedger = compact（无脚本面的树不写键）  +  manifest.scriptLedger 总账
        │  fetch（浏览器）
        ▼
viewer.js  取值 / 比率 / 徽章 / 章节（scriptLedgerOf / scriptRatesOf / scriptStepChipsOf / scriptLedgerWarningsOf）
```

`manifest.json` 只放侧栏 / 总览 / 徽章 / 冗余面板一行式需要的**摘要**（planId、
parentPlanId、规则/条件/阶段/**意图**计数、动作构成、预测、评分、解码后的角色、六指标
compact、**实战证据摘要**、**可用图标 id 清单**），不放规则正文——规则正文在点开某棵树时
才 `fetch`（单棵 30~70KB）。19 个数据集 / 643 棵树时索引约 **1.4MB**，
与产物总量仍解耦；首屏加载 manifest + names + share-id ≈ 1.5MB（本地服务、无网络）。
**逐规则匹配表**体积大（~1MB），单独落 `evidence.json` 由页面按需拉一次，
manifest 里只留 `tree.evidenceSummary`（战绩/覆盖率/兜底率）。
`pattern-stats.json` 浏览器默认不加载，只有点「全量统计」链接时才打开。

### 4.2 前端可测性

`viewer.js` 是 ES module，纯函数全部 `export`（`ruleIdentity` / `isAnyOfCond` / `conditionKey` / `flagKey` / `flagChains` /
`matchChains` / `ruleDelta` / `diffPlans` / `prevGenOf` /
`findShadowed` / `sortLayerChain` / `decodeDeck` / `countBy` / `createFormatters`，
意图网侧的 `meshOf` / `diffMeshes` / `shadowedEdgesOf` / `layoutMesh` / `ruleHitKey` / `edgeKey`，
以及统计侧的 `cloneCoverageRate` / `cloneBadge` / `statsMetrics` / `statsDelta` /
`aggregateStats` / 阈值常量，**脚本台账侧的 6 个契约 §5.1 冻结名**
`scriptLedgerOf` / `scriptRatesOf` / `scriptEventLabelCn` / `scriptPolicyLabelCn` /
`scriptStepChipsOf` / `scriptLedgerWarningsOf` + 2 个非冻结导出
`scriptOf` / `scriptStepEventTextOf`），DOM 访问只在函数体内、模块顶层仅有一句
`typeof document !== "undefined"` 守卫。`build-manifest.mjs` 的
`mergeStatsIntoManifest` / `mergeLedgerIntoManifest` / `exportScriptLedger`、
发现侧的 `discoveryAudit` / `discoverDatasets` / `resolveDiscovery` / `probeLayout` /
`probeNamedLayout` / `contentProbePlanDoc` / `loadDatasetsConfig` / `matchDatasetRule`
（**唯一实现**；`serve.mjs` 只实现命名探针的异步版 `probeRoot`，一致性由 smoke 逐目录核对）、
身份侧的 `readHarnessModel`（本代产出模型）/ `modelSplitKeys`（代际链被模型轴切开的守卫）、
`plans` 侧
`parsePlanName` / `isPlanDoc` / `formBaseOf` / `buildFormPairs` / `battleRunDirs` /
`collectBattleEvidence` / `evidenceSummaryOf` / `collectDefIds`、battles 侧
`battlePairs` / `parseArm` / `ARM_ORDER`
同样是可 import 的纯函数（main 有
`import.meta.url === process.argv[1]` 守卫，**且 import 时不再解析 argv**——否则
`serve`/`smoke` 的旗标会被吃掉、`--help` 还会让 import 方 `process.exit`）。
`serve.mjs` 同样带 `IS_MAIN` 守卫（import 只取判据、不起监听），所以 smoke 能直接
`await serveProbeRoot(dir)` 做交叉核对。于是 `smoke.mjs` 可以用 Node 直接
`import` 它们跑断言，无需 jsdom：

```
$ node scripts/plan-tree-viewer/smoke.mjs
  ✓ ruleIdentity when 换序等价
  ✓ match：同 then 的条件改写合并为 modified
  ✓ ruleDelta：then 字段旧→新
  ✓ seq-fields 判定为 plans 布局（plans 优先于 battles）
  ✓ parsePlanName：v1.seed…（形态 A/B 命名）
  ✓ meshOf：入口仲裁序按 entry_priority 降序
  ✓ meshOf：只有「非赢家」的恒真入口被遮蔽
  ✓ shadowedEdgesOf：不做条件蕴含判定（非恒真边不被互判）
  ✓ diffMeshes：出边按 to 配对（删 2 / 改 1 / 加 0）
  ✓ diffPlans：意图网变动计入 totals.changed
  ✓ buildFormPairs：同 base 同代互为形态对
  ✓ scriptLedgerOf：无 scriptLedger 的树返回 null
  ✓ scriptRatesOf：yieldRate = (stepMiss + cpf-frozen) / E（d0 = 92/201 ≈ 0.4577）
  ✓ 每个「非首代」的变动摘要与现算一致（673 棵）
  ✓ 全部规则都有合法 action_case（45818 条）
  ✓ opening 条目均无 then（15446 条，渲染器必须分支处理）
  … 394 通过 / 0 失败
```

### 4.3 无头几何自检

`check-layout.mjs` 由 `index.html` 派生一个临时探针页（同标记、同源，末尾注入量测
脚本），跑完后把几何量测写成 JSON 塞进 DOM，再用 `chrome --headless --dump-dom`
读回来，最后删掉探针页。覆盖 30 个场景（General / Single+组合链 / **r1 自动基准** /
**r0 首代** / **只看变动** / **代际时间线** / **plans 布局手臂作单元** / **plans 多种子分层** /
**手臂并排（on ← off，原始 unknown 现场）** / **anyOf 析取组** / **计划旗标链** /
**意图网（GamePlanV2）** / **V1↔V2 并排** / **意图网窄窗 900px** / **一单元多牌组（candidates-ab-v40）** /
**嵌套实验根（mini-tournament-20260919/{iterate,base-run}）** /
**裸树形态数据集（`offpolicy-reflect-probe-20261011`：全树没有 `plans/`，§2.4 现场）** / 总览 / 900px 窄窗 /
**脚本台账宽窗** / **脚本台账窄窗 900px** / **脚本台账降级：无脚本面的树不渲染空章节**）。每个场景都跑四条公共断言：
**无横向溢出 / 无越界元素 / 无占位符泄漏（`unknown`·`undefined`）/ 无 `[object …]` 泄漏**
（最后一条是「把元素当文本塞进 `textContent`」这类拼装错误的哨兵——本次在 `layerTag` 上踩过一次）。
场景专属断言覆盖：规则卡数量与内部裁切、条件 chip 文字裁切、规则卡最小可读高度、
冗余面板六指标与两条可展开明细、克隆徽章、意图图节点/边/priority 标签计数、入口仲裁行数、
kind 徽章、出边 chip、诊断七项、匹配徽章、**图标资产已加载且无破图**、**脚本台账章节
（`#script-ledger` + `.script-ledger` + `data-section` 三个锚点齐备、口径图例写明 §3 的分子分母、
事件/策略词表 ≥6 chip、逐意图表与逐步匹配表非空、表头与被裁切文字为零）、**无脚本面的树不渲染空章节**。
这样在没有视觉能力的模型上也能回归排版。

```
$ node scripts/plan-tree-viewer/check-layout.mjs
── 意图网（GamePlanV2） ──
  ✓ 无横向溢出 — scrollWidth=1664 viewport=1664
  ✓ 无占位符泄漏（unknown/undefined） — []
  ✓ 无 [object …] 泄漏（元素被当文本拼进去） — []
  ✓ ③ 意图网区块已渲染 — ③ 意图网（intents · GamePlanV2）4 个意图 · 8 条声明边
  ✓ 形态徽章 = V2 — 形态 V2
  ✓ 意图图有节点 — nodes=4
  ✓ 意图图有边且有 priority 标签 — edges=8 labels=8
  ✓ 诊断行六项齐全 — counts=7
  ✓ 实战命中徽章已渲染 — hit=28 zero=0
  ✓ 图标资产已加载（矢量 + 卡面） — svg=102 card=20
  ✓ 无破图（资产同步失败会退化为无图标，而不是 404 破图） — broken=0
结果：全部通过
```

### 4.4 已知边界

- 索引保鲜是 `serve.mjs` 提供的；用第三方静态服务器时需手动重建索引（见 §1.1）。
- **`plans/` 的单元是「目录全路径」**：`r8-d0` 与 `r8-d0/iter1-weak-discipline` 算两个单元
  （拍扁会丢掉变体关系）。模型轴取 `plan.author` 而非目录名，故 `plans/qwen-max/` 下的树
  归到模型 `qwen3.8-max-0902`，单元仍显示 `qwen-max/off`——冗余但不会错。
- battles 布局的**手臂名解析**（`parseArm`）按 token 容错，覆盖三种已知命名风格
  （`b1-on-d0-vs-off-d0` / `ds-d0-off-base` / `qw-d0-s2-on-off`）。解析不出手臂的
  `plan.side*.json` 会被**跳过并在构建日志里报数**（不猜、不猜错）；`smoke.mjs` 对
  未知命名断言返回 `null`。**嵌套 run 目录**（`battles/<分组>/<手臂>/`）不走 `parseArm`，
  直接用路径定名（分组名比名字里的 token 可靠）。2026-11 起另有一个**有界白名单**
  `newIterationArm`：`e` / `v`、`arm-<hex>`、`arm-<NN>-<slug>` 这类「目录名本身就是手臂标签」
  的名字直接取目录名，其余未知命名仍跳过。
- **证据扫描有读盘预算**（2026-11）：单个数据集的 run 目录数超过
  `PLAN_VIEWER_EVIDENCE_MAX_RUNS`（默认 1200）时按排序后的下标等距取样；
  读 `plan_trace.json` 摘要的 run 数上限是 `PLAN_VIEWER_EVIDENCE_MAX_TRACE_RUNS`
  （默认 240）。games / 胜负 / 逐规则匹配次数仍来自已扫描 run 的 `summary.json`，
  trace 条目录像本来就是抽样读数。抽样结果写进 `manifest.datasets[].evidenceSampling`
  （`total` / `scanned` / `stride` / `traceRuns`）并在构建日志打一行警告。
  没有这层预算时，`tournament-v40-flash-r4-20261105`（13,700 个 run）单个数据集就要
  8 分钟以上。需要全量证据时把两个环境变量调大。
- **意图网的诊断只做两条机械规则**（§6.2）：恒真入口遮蔽 + 恒真边遮蔽/图论可达性。
  条件之间的蕴含/互斥一律不判定——`[round>=5]` 不会被 `[round>=3]` 判成被遮蔽。
  「判不了」不进任何告警计数，UI 文案上也避免「死边」措辞。
- 实验 run 目录没有 `ratings/`，故总览的 Elo 列显示 `—`；**实战胜率/局数**改由
  `battles/**/summary.json` 提供（§3.8）。没有任何 run 数据的树这两列都是 `—`。
- **图标资产可能缺失**：`packages/ui_assets/` 在本 checkout 里不存在时自动退到
  `packages/card_images/`，两者都没有的 defId 就不渲染图标（不留破图）。
  `manifest.assets.cards` 是可用集合，前端只在集合内发 `<img>`。
- `output/_viewer/` 是生成物且 `output/` 已被 `.gitignore` 忽略，所以图标同步的
  一次性拷贝成本（约 190 个 webp）不会进版本库。
- 「~ 修改」是启发式判定：`then` 逐字相同最可信；`action_case` 同 + 条件 Jaccard ≥ 0.5
  是次一级，卡片徽章 tooltip 会标出依据与相似度。阈值定得偏保守——宁可报成
  `+新增 / −删除` 两条，也不把两条无关规则硬凑成「改写」。
- 改动幅度过大（`then` 与条件几乎全换）的规则仍会显示为一条新增 + 一条删除，
  这是符合事实的呈现，不做进一步归并。
- 只扫 `output/tournament-*/portfolios/**`。同目录的 `plans/`（扁平的起草期档案）
  与 `candidates-ab-v40`（候选臂 `PlanAlternatesV1`）未纳入——前者是同一批树的
  中间档案，后者的 schema 是「多候选 + 评审」而非单棵树，需要另一套视图。
- 冗余统计是**逐文件**的：manifest 里每棵树各算一份，**不做 planId 去重**（与
  `pnpm run plan:pattern-stats` 的「按 planId 全局去重」不同）。同一棵树被多处
  归档时查看器会各显示一次（这正是「看这一棵文件」的本意）；需要语料级对账
  （分桶、跨代保留率 P7、臂不池化）请用 CLI 的 `report.json`。
- 统计产物依赖 `gnx`（tsx）跑 TS 源码：本机没有 `@gi-tcg/config/bin/gnx.mjs` /
  node_modules 时桥接失败，manifest 会写 `stats.ok=false` 并 **不再反复重试**，
  页面在 ⑤ 面板与徽章位置显示「统计不可用」；此时其余功能（树正文、diff、
  遮挡诊断）完全不受影响。`build-manifest.mjs --no-stats` 是同一形态。
- 增量判据是 `relPath + mtime + size`：只改内容不改 mtime（极端情况）不会重算；
  反之 `touch` 一个文件会触发那一棵树重算（实测 `重算 1 / 复用 131`）。
  删掉 `pattern-stats.json` 会触发一次全量重算（`重算 132`，脚本内 ~0.7s）。
  改判据源码（`pattern-stats.ts` / `rule-key.ts`）会同时触发两种失效：mtime 触发
  rebuild、判据指纹触发统计缓存整批作废（只改内容不改 mtime 时由后者兜底）。
- `--only <ds,...>` 会把 `pattern-stats.json` 精简到该子集：下一次全量重建时
  其余数据集的树不在 `--prev` 里，会重算一次（多花一次全量时间，不影响正确性）。
- **脚本台账桥接与统计同形但读盘更省**：全库 17 万份 `plan_trace.json`，**只读有脚本面的树**
  （`summary.counts.scriptSteps` / `scriptIntents` 为 0 ⇒ 直接 `skipped`）。桥接失败或
  `--no-ledger` ⇒ `manifest.scriptLedger.ok = false` + `error`，**不阻断索引**且不再反复重试。
  注意 `ok` 的判据是 `error === null && failed === 0`——**语料整体没有脚本面时 `trees = 0`
  同样是 `ok = true`**，所以「`ok=true`」不等于「有脚本读数」。
- 脚本台账的增量判据是 `relPath + mtimeMs + size + traceSig`（trace 集合指纹），比统计多一项：
  重跑一批对局（plan 没改、`plan_trace*.json` 变了）会正确重算而不是复用；判据指纹变了则整批作废。
- 克隆徽章阈值（40% / 55%）是经验常量，不是判据：只影响标色，不影响数字。
- 遮蔽判定是语法级包含，不理解字段之间的蕴含关系；跨层判定只在 ⑦ 组合链上给出计数。
- 阶段规则的组合链按「全部阶段都进链」的静态上界展示，与执行期「只进匹配到的阶段」
  不同，界面上已注明。
- diff 把「同一条规则被改写」记成「新增 + 删除」两条（规则身份不含理由），
  改写幅度大时这是符合事实的呈现。
- ⑤ 面板的 delta 只在「两代都有统计」时出现；基准代属于另一个数据集时不会跨集比较。
- **锚点断言与测量读数都按 `planId` 连接，不做内容比对**：树被改过而旁档 / 报告没重跑，
  就是「连不上」——①c 走「无旁档」降级、①d 走「未参与任何测量」降级。这是刻意的：
  用 `planFile` 或文件名连接会在归档副本 / 改名 / 内容漂移时静默错配。
  **同一条口径也适用于 ①f 反思产物**（`basePlanId` → 树），所以**同一个 `planId` 出现在
  多个数据集时，读数会挂到这几棵树上**——实测 §2.4 那次修复后，off-policy 探针对 L1 base 臂
  planId 的 50 份 replay-report 就挂到了 `l1-integration-battles-20261010` 的 base 臂树上
  （那是「这棵树真的被反思过 50 次」的事实陈述，不是错配）。
- **测量读数的 scale 只认 `deltaLogit`/`seLogit`**（见 §3.10）：现存 22 份
  `arena-report.json` 全是 F10 勘误前的产物，逐树面板一律重算并打「legacy 半尺度（已重算）」
  徽章；`gate-report.json` 的 5 份全在 `plan-gate-live-20260918/`（verdict 全 inconclusive、
  `adoptionBlocked=true`）；**`select-report.json` 全库目前 0 份**，该分支是照 schema
  写的、尚无真实产物走过（`plan.selected.json` 同样为 0 份）。
- **不索引的产物（有意为之，不是漏掉）**：`output/` 下还有一些带决策树的目录，
  它们要么是同一批树的中间档案、要么是测试残留，索引进来只会稀释侧栏：
  ① `plan-oneshot/{heuristic,random}-baseline-20260910/**`、`whale-mama-20260910/**`
  （约 340 份 `plan.side0.json`，是 LLM 对参照实现的早期对局档案）；
  ② `tool-audit-scratch/**`、`mechanism-verify/**`、`cost-deduct-verify/**`
  （CLI 自检的裸 run 目录，含伪造端点脚本）；
  ③ `qwen-harness-verify-20260913/d1.r0.json`、`i18n-smoke-20260913/{author,reflect}/`
  （单文件基本可用性检查）；④ `candidates-ab-v40/plans-zh-backup/**`（中文备份副本，
  与 `plans/` 下的树重复）；⑤ `_` 前缀目录（`_smoke-48-flash` 是一套完整的三布局数据集，
  仅因 `_` 前缀被跳过——它同时也是「跳过下划线目录」这条规则的活体样本）。
  **2026-10-13 起这份名单有了机器可读的形态**：凡是被**内容探针**判为候选而又不该入索引的，
  一律写进 [`datasets.config.json`](./datasets.config.json) 的 `exclude[]`（必须带 `why`），
  并由 `smoke.mjs` 断言「每个条目都有理由」「不误伤命名布局的数据集」；①②④⑤ 四类
  根本不经过内容探针（`plan.side*` 不建树 / 前缀跳过 / 备件不在 `plans/` 下），
  所以不需要条目。反过来，**一个都没登记、却含裸树的新目录**会让 smoke 红（§2.4、§6）。

---

## 5. L1 批次键覆盖（2026-10-09/10）

2026-10-09/10 的 L1 批次（L1-3/4/5/6/8/9/10 + 集成对战）在**三族产物**上各加了一批
**增量可选键**：计划 schema（`values` / `budget` / `then.scoreWeights` / 新字段词表 /
`sampling` 两留痕键）、trace 对局读数（条目 `budget` / `chosen.diceSpent` /
`scoreBreakdown` / threat 后验腿 / `thenMissBudget`）、反思裁决产物
（`resultClaims` / 强度闸目录 / 顶层段 patch op）。本节是**这一批的逐键落点与降级行为清单**。

四条适配纪律（与工具既有模式一致，全程只加不改）：

1. **只增可选键**：四族键全部是「计划/产物里没有 ⇒ 行为逐字节不变」，查看器为它们新开的
   四块（`④c` / `①e` / `①f` / `⓪` 顶层段差异）**没有对应数据时整块不渲染**——
   不占位、不写空态、不报 0。
2. **无面不渲染**：`④c` 三段全无 ⇒ `renderPlanSections()` 返回 `null`；
   `①e` 无 `runReading` ⇒ `null`；`①f` 三份产物全无 ⇒ `null`。
3. **build 期出统计、前端只取值**：trace 条目录像（`readTraceDigest`）、run 级读数聚合、
   反思产物抽取（`collectReflectionArtifacts`）全在 `build-manifest.mjs` 里做完，
   落 `_viewer/batch-readings.json`；`viewer.js` 只读现成数字、做阈值与措辞。
4. **不重算判据**：`values` 的打分口径、`budget` 闸的行为、`scoreWeights` 的权重合并规则、
   `rounds` 的回合差口径全部**引 schema / CLI 的原文**，本工具只搬运与渲染。

### 5.1 逐键清单

| # | 键 | 渲染落点 | 降级行为（无此键时） |
|---|---|---|---|
| 1 | 顶层 `values`（`{"defId:<id>"\|"tag:<tag>": {value, perDie?}}`，L1-3/5） | **④c 价值表**（`[data-section="plansections"] .plan-values`）：逐条 `键语法 → 卡名/类 → 价值 N · 每骰 M`；面板写明「该表本身不参与打分」；树头徽章 `价值表 N 条` | 无 `values` ⇒ 子块不渲染；**空表 `{}`**（有键无条目）单独渲染成「空表：与默认逐字节等价」——两者含义不同，不合并 |
| 2 | 顶层 `budget.perTurn[]`（`{when, diceMax}`，L1-9） | **④c 骰预算**（`.plan-budget`）：`#i` + WHEN 条件 chips（走 `FIELD_RULES` 人话）+ `本回合骰上限 K`；树头徽章 `骰配额 N 条`；`when` 里出现的新字段（如 `self.diceSpentThisTurn`）同表认领 | 无 `budget` ⇒ 子块与徽章都不出现 |
| 3 | `then.scoreWeights`（`{damage?, cost?, clamp?, killBonus?, feature?[]}`，L1-3/5） | **规则卡的 THEN 行 mod chip**（`scoreWeightsTextOf()` → `加权 伤害×2 · 按剩余 HP clamp · 费用×-1 · 斩杀×3 · 价值表取值×1.5`）+ **④c 的加权 tie-break 汇总**（逐条规则 + 所在层 + priority）+ 改写明细里走同一套人话（不再甩两坨 JSON） | 无 `scoreWeights` ⇒ 不画 chip；`{}` ⇒ 画成 `加权 tie-break（全部走隐式权重）`（**显式声明 ≠ 隐式默认**，故要画） |
| 4 | 新字段词表（L1-6 `self.canAfford.<skill>.withinTunings.<K>` / `dice.canReach.<el>Omni.withinTunings.<K>`；L1-10 `self.cardPlayedThisGame.<defId>` / `self.tuningsThisGame` / `opp.cardPlayedThisGame.<defId>`；L1-9 `self.diceSpentThisTurn`；L1-8 `opp.threat.maxDamageWithinActions.<N>` / `lethalPPost` / `burstPPost`；另含 `opp.estimate.*` 全族） | **`FIELD_RULES` 中文标签**（条件 chip 与检索面）：如 `至多 2 次调和内可精确支付「重华叠霜」`、`对手 3 个动作内伤害上界（2 次换人 + 1 次技能）`、`对手一击斩杀概率（后验融合 · 缺估计快照时回落静态值）` | 域外字段仍退化为原路径显示（绝不抛错）；`smoke.mjs` 对 L1 语料断言 **0 个未识别字段**，漏补会红 |
| 5 | `sampling.discardBurnRisk?: number[]`（③ 调和烧牌留痕） | **树头徽章** `弃牌烧牌风险 N 张`（bad）+ **元信息行** `弃牌留痕 立本(322008)、…`（tooltip 写明 lint ⑨b 判据）+ **①f 的「修订稿弃牌留痕」行**（含修订稿 candidate 的该键） | 缺键 / 空数组 ⇒ 都不渲染（**不是「无风险」**——旧产物根本没有这条通道）；本树徽章只看本树自己的 `sampling`，「修订稿」徽章另走 `reflectionSummary.burnRisk` |
| 6 | `sampling.adoptionNote` 的 `:error` 判别位（L1-4 强度闸放行留痕） | **树头徽章** + **元信息行**：无 `:error` ⇒ `强度闸放行留痕`（warn，读作「**测了但不确定**」）；带 `:error` ⇒ `强度闸未跑成`（bad，读作「**根本没测成**」）。`adoptionNoteOf()` 是纯函数（smoke 单测钉住两种判别） | 缺键 ⇒ 不渲染（**不是「闸没跑」**）；`①f` 的强度闸行另按 `gate-report` 自身字段渲染，与 `sampling` 独立 |
| 7 | 条目 `budget: {spent, max, entry, hit, filtered?}`（配额闸读数） | **①e 的 trace 键覆盖格**：`条目 budget 键 N 条（闸生效 X · 未生效 Y）` + `预算滤除候选 Z 张 / W 次（单次最大 M 骰已花）`；**条目录像**逐条贴回 `budget 3/2 闸生效 滤 5` | 该批 trace 无 `budget` 键 ⇒ 格子写「无」（**是「本批 trace 没有这个读数」，不是 0 次**）；整个 `trace` 为 `null` ⇒ 该 run 不画 trace 块 |
| 8 | 条目 `chosen.diceSpent`（净支出，**含 0**）/ `chosen.diceSpentReset: true` | **①e 的 trace 键覆盖格**：`chosen.diceSpent N 条（0 支出 a · 正支出 b · 均值 m · 上限 M）` + `diceSpentReset R 条`（回合作用域的直接证据）；条目录像里 `diceSpent 0 ↻reset` | 同上；**0 支出照常统计并显示**（0 是真实读数） |
| 9 | 条目 `chosen.scoreBreakdown`（加权分解；声明了 `scoreWeights` 的计划才有） | **①e 的 trace 键覆盖格**：`chosen.scoreBreakdown N 条`；条目录像里 `scoreBreakdown K 项` | 无 ⇒ 写「无」（旧计划没有加权通道，分数分解不存在） |
| 10 | 条目 threat 新键 `maxDamageWithinActions2/3` / `lethalPPost` / `burstPPost`（L1-8） | **①e 的 trace 键覆盖格**（`N=2 ×497 · N=3 ×497 · lethalPPost ×497 · burstPPost ×497`）+ **`FIELD_RULES` 标签**（条件里的同族字段）+ 条目录像里 `threat lethalPPost/burstPPost/…` | 逐键计数、逐键取默认值；`N=1` 与 `maxDamage` 同义，故实测 trace 里 `maxDamageWithinActions1` 恒 0（引擎只写 2/3）——面板按实测显示，不假装 |
| 11 | 条目 `thenMissBudget?: string[]` + trace `summary.perRuleThenMissBudget`（被 budget 闸滤掉的**正交**归因，①） | **①e**：条目级 `thenMissBudget` 格子 + 条目录像里的键列表；**整局口径**的 `summary.perRuleThenMissBudget` 另给可展开 `Top 12`（两个口径**分开列**：抽样条目级 ≠ 整局级） | 两者独立取默认值；旧一档 trace 只有前者为 0（`smoke.mjs` 用 round1 的 `batches/budget` 钉住「如实读 0、不虚报」） |
| 12 | summary `seatPairs: true` + `perSeat: {side0:{games,wins,losses,draws}, side1:{…}}`（④） | **①e 的 run 级统计区**：逐 run 卡片给 `N 局 / 战绩 / 胜率 / 平均轮数 / 覆盖 / 兜底` + `seatPairs 已配对` 徽章（tooltip 说明「同 seed 两侧各一局，逐侧读数才可比」）+ 逐侧 chip `side0：10 局 · 0胜 10负` | `seatPairs !== true` ⇒ 不画配对徽章；无 `perSeat` ⇒ 不画逐侧行（**未配对时两侧局数不等，逐侧读数不可比**，故不硬凑） |
| 13 | `<out>.replay-report.json` 顶层 `resultClaims: {reading, claims[]}`（②） | **①f 的结果指标 claim 块**：读数行（`source · verdict · pairs · +Npp`）+ 逐条 `命中/未命中/待裁决/无目标` 徽章 + detail 原文 | 无 `resultClaims` 键 ⇒ 写一行「该 replay-report 无 resultClaims 键（本轮没有结果指标 claim，或该通道尚未落地）」；`reading === null` ⇒ 标「无可用读数（全部 deferred）」，**不得读作 miss** |
| 14 | `<out>.strength-gate/<label>/` 目录（`base.json` + `candidate.json` + `gate/gate-report.json`） | **①f 的强度闸块**：逐组 `label` + `N 对` + 裁决徽章 + `采纳未被阻止/被阻止` + `Δ pp` + `ΔWR pp` + `95% CI` + 裁决理由 + base/candidate 存在性 + 修订稿 planId + 修订稿留痕 | 无该目录 ⇒ 整块不出现；`gate-report.json` 读不到 ⇒ 该组不落档（不写空组）；**缺 `base.json`/`candidate.json` 会在行内如实标注**「（缺 base.json）」 |
| 15 | patch 新 op `revise_budget` / `revise_values`（reflection/verdicts 的归因键 `budget` / `values`） | **①f 的 reflection 裁决块**：`ruleRef ∈ {budget, values}` 的行加 chip `revise_budget（顶层段）` / `revise_values（顶层段）`，tooltip 写明「perTurn / values 整段替换 + null 删段」的口径 | `ruleRef` 为规则键 ⇒ 照原样显示；无 `reflection.json` ⇒ 整块不出现 |
| 16 | gate-report `rounds: {n, baseAvg, revisedAvg, diffAvg, method}`（③） | **①f 的强度闸行**：`回合数 n=20 · 基线 7 → 修订 6.15（Δ -0.85）`（`roundNum()` 收两位小数，避免 1e-14 浮点噪声被当成精度）；tooltip 给出 `diffAvg = mean_i(revisedRounds_i − baseRounds_i)` 与 `method` | 该 gate-report 无 `rounds` 键 ⇒ 显示 `回合数差 n/a`（**不是 0**，不得读作「两边回合数相同」） |

### 5.2 落点与锚点

| 新增/改动 | DOM 锚点 | 说明 |
|---|---|---|
| **④c 价值表与骰预算** | `[data-section="plansections"]` + `.plan-values` / `.plan-budget` / `.plan-scoreweights` | 三段全无 ⇒ 返回 `null`；`scoreWeights` 的空对象也渲染（显式声明） |
| **①e 对局读数** | `[data-section="runreadings"]` + `.reading-run` / `.reading-cell` / `.trace-sample` | 逐 run 卡片；**trace 是取样**，卡片头明写 `取样 sampled/games 局 · N 个决策点` |
| **①f 反思产物** | `[data-section="reflection"]` + `.claim-row` / `.claim-badge` / `.gate-line` | 三份产物（replay-report / reflection / strength-gate）各自成块，按 `basePlanId` 挂回 |
| **⓪ 顶层段差异** | `[data-plan-section="values"\|"budget"]` + `.section-delta` | 面板视图只列**动过**的段（时间线用 `allGroups` 全列）；跳转 chip 在 `.change-tools` |
| **树头 / 元信息徽章** | `.tree-head .badge` / `.meta .k` | `价值表 N 条` / `骰配额 N 条` / `加权 tie-break N 条规则` / `弃牌烧牌风险 N 张` / `强度闸放行留痕`·`强度闸未跑成` / `强度闸 ×N` / `修订稿弃牌烧牌风险 N 张` |

### 5.3 代际 diff：顶层段（`values` / `budget`）的增删改

`diffPlans()` 新增 `delta.sections[]`（与 `groups[]` / `opening` / `mesh` 并列，
**计数并入 `totals.changed`**，故「规则链一字未动、只删了预算段」不会被报成「本代无变动」）：

- 配对纪律：`values` 的槽位 = **键语法本身**（`defId:<id>` / `tag:<tag>`，同键不同值 ⇒ `~ 改写`
  并给 `价值 3 · 每骰 -0.5 → 价值 4 · 每骰 -1`）；`budget.perTurn` 的槽位 = **数组下标**
  （数组序即求值序、首条 `when` 全真者生效 ⇒ **重排会改变行为**，不能按内容多重集消解）。
- 整段新增 / 删除（`status: "added" | "removed"`）**逐条列全**——这正是本批次现成的案例：
  round1/round2 的 `r1` 都删了 `budget` 段（`r1 ← budget`，自动基准）。
- **手臂词表白名单扩了两项**：`ARM_TOKEN_RE` 加 `budget` / `r1`（L1 批次的臂名就是
  `batches/{base,budget,r1}`）。不加的话 `batches/budget` 与 `batches/r1` 会被
  `parseArm` 判成未知臂**整棵跳过**，页面上根本看不到这条 diff。全库扫描确认
  新增解析面只多出这两个 L1 臂（`weird-name-here` 一类仍返回 `null`，不猜）。

### 5.4 trace 取样的成本纪律（为什么有闸）

全库 17 万份 `plan_trace.json`，无差别读会把索引重建拖垮。故：

- **闸** = 该 run 的计划声明了 L1 决策面键（`budget` / `values` / `then.scoreWeights`）
  **或** summary 带了 L1 读数键（`seatPairs` / `perSeat` / `perRuleThenMissBudget`）。
  闸不通过 ⇒ `trace: null`（**不写空态**）。L1-8 的 threat 后验键落在同一批 trace 上，
  实测与前三族键同文件，随同一取样一起覆盖。
- **上限** = 每个 run 目录 `TRACE_DIGEST_CAP = 20` 局，并把 `sampled` / `games` 两个数
  一起落档 ⇒ 读侧永远能看出「这是取样」。
- **是读数不是判据**：逐条读数（`budget.hit`、`diceSpent.sum`、`thenMissBudget.perRule`）
  都是对**读到的那几局**的求和，措辞上不冒充全量；`trace.summary.perRuleThenMissBudget`
  是**整局**口径（trace 自带 summary），故与条目级分列两栏。

### 5.5 已知边界与偏差（本批次）

- **`values` / `then.scoreWeights` 在现存产物里没有真实样本**（`k1b-scoreweights-smoke-20261009/plan.json`
  实际未含 `scoreWeights`，全库 `perDie` 零匹配）。这两键的渲染用**合成夹具**验证：
  `smoke.mjs` 覆盖 `scoreWeightsTextOf` 与 `diffPlans` 的 `values` 增/改/删；渲染面另用
  临时夹具数据集（`<root>/fixture/plans/fixture/plan.r{0,1}.json` + `build-manifest.mjs --root`）
  经无头浏览器量测确认 `④c` 三段与 `⓪` 的 `价值 3 · 每骰 -0.5 → 价值 4 · 每骰 -1`
  逐条渲染正确；验证后夹具已删除、主索引已重建。
- **`sampling.adoptionNote` 的 `:error` 分支同样无真实样本**（现存 `:error` 只出现在
  `gate-fix-verify/probe-summary.json` 这类**读数汇总**里，不是 plan 的 `sampling`）；
  该分支由 `adoptionNoteOf()` 的纯函数单测 + 上述夹具的徽章验证。
- **强度闸的 `candidate.json` 是「写入文件前」的修订稿**：它带 `temperature` 而**不带** `sampling.discardBurnRisk` / `adoptionNote`（两键由写入文件前的检查 `plan-landing.ts` 写入，`sampling` 又不进 planId ⇒ `candidate.json` 与已写入文件的树 planId 相同、留痕键只有后者有）。实测两份 gate 的 `candidate.json` 都是 `{temperature:0.2}`，而 `replay-report` 的兄弟计划（已写入文件的树）带 9 个烧牌 defId。所以 ①f 的「弃牌留痕」读数落在 **replay-report 的修订稿行**与**树头徽章**上（`reflectionSummary.burnRisk`），gate 块内那行只在 candidate 真的带键时才渲染——**没有就是不渲染**，不伪造。
- **`①f` 与 `①d` 会同时显示同一份 `gate-report.json`**：`①d` 是既有的 protocol v3 通用面
  （裁决 / `adoptionBlocked` / `Δ pp` / CI），`①f` 是 L1 的反思产物面（**`rounds` 回合数差**、
  目录形态、修订稿留痕）。两份读数同源同值、**不互相替代**——`rounds` 只在 `①f`。
- **run 路径的 `rel` 可能为空串**（内容发现出来的 run 根，`battleRunDirs` 的 `rel` 相对根而非
  相对数据集），故 `runReadings[].dirRel`（相对数据集）另落一档，页面用
  `<数据集>/<dirRel>` 显示，避免多个根下同名子目录互相冒充。
- **`--only <ds>` 会把 `evidence.json` / `batch-readings.json` 一并裁到该子集**
  （既有行为，`pattern-stats.json` 同理）。要看全量就重跑一次全量重建。
- **`serve.mjs` 无需改动**：`batch-readings.json` 由 `build-manifest.mjs` 与其它产物一起
  重写，服务端按路径直接静态送出；`VIEWER_SOURCE_FILES` 已包含 `build-manifest.mjs`，
  改源码后刷新页面即自动重建。

---

## 6. 产物接入与测试流程执行规范

**这一节是给「以后往 `output/` 里落新产物的人」看的操作规范**，起因是 §2.4 那次事故：
一个含 60 棵树的实验目录在侧栏里消失了**两天**没人发现，因为四道环节里没有任何一道
会报错——发现规则判不出来、mtime 判据看不见它、`smoke.mjs` 不检查发现完整性、
README 的散文裁定表也没有它。**规范的目标是让这类问题在第一次就跑红，而不是靠人眼。**

### 6.1 新实验产物落地后（每次跑完一批）

```bash
cd packages/gi-agent

# ① 发现面体检：内容探针命中集合 ↔ 人工台账是否一致（含成本/正确性两条闸）
node scripts/plan-tree-viewer/build-manifest.mjs        # 重建索引；注意开头那行「发现数据集 N 个（…）」
node scripts/plan-tree-viewer/smoke.mjs                 # 507 项，含发现面与身份轴不变量

# ② 浏览器面（几何与行为；走服务、读的是 _viewer/ 里的副本）
node scripts/plan-tree-viewer/check-layout.mjs
```

判读规则：

| 现象 | 含义 | 处置 |
|---|---|---|
| 重建日志出现 `⚠ 内容探针发现 N 个台账外目录` | 新形态产物落地了，没人裁定 | 见 §6.2 |
| `smoke.mjs` 红在「内容探针匹配集合与正面台账逐字一致」 | 同上（这是**主闸**） | 见 §6.2 |
| `smoke.mjs` 红在「命名布局探针两处实现逐目录一致」 | `build-manifest` 与 `serve` 的判据漂移 | 以 `build-manifest.probeNamedLayout` 为准，同步 `serve.probeRoot` |
| `smoke.mjs` 红在「serve 的发现面与索引自述逐 id 一致」 | 索引过期或 serve 少了内容探针数据集 | 重跑 `build-manifest.mjs`；仍红就是 `serve.contentProbeRoots()` 与 `manifest.discovery` 不同源 |
| 侧栏里连数据集都没有，但重建日志说「数据集集合变化 / 出现索引未见过的顶层目录」 | 就是 §2.4 那类静默盲区（serve 已经会主动判过期） | 见 §6.2 |

> **`serve.mjs` 会自己发现「索引没见过的顶层目录」**（`indexStale()` 的廉价判据），
> 所以正常情况下你只要开着服务，刷一次页面就会触发重建；上面三条命令是**离线核对**，
> 用于「跑完一批就想确认没漏」以及 CI/交接。

### 6.2 发现面变了（新增产物形态 / 新实验目录）——三选一

按这个顺序问自己，**必须落到其中一条**，不允许「先不管」：

1. **它应该出现在查看器里** ⇒ 说明它已经是四种形态之一（`plans/` `portfolios/`
   `battles|batches/`，或**裸树形态**——只要有合法 `GamePlanV1` 落在 ≤4 层内）。
   那就把它加进 `datasets.config.json` 的 **`expectContentProbe[]`**（带 `why`），
   然后重跑 §6.1 ①；顺手在 `check-layout.mjs` 的场景表里加一个开这棵树/这个数据集的场景
   （照 §2.4 那次的 `bare` 场景写——**浏览器面**的回归才是这次事故真正的哨兵）。
2. **它不该出现在查看器里**（基本可用性检查残留、故意畸形的夹具、与别处重复的归档）⇒ 加进
   **`exclude[]`**（`{ id: <id 或 glob>, why }`，`why` **必填**——`smoke.mjs` 会断言），
   然后重跑 §6.1 ①。
3. **它是新的命名布局**（例如某脚本改成落 `<ds>/trees/`）⇒ 那要在
   `build-manifest.mjs` 的 `LAYOUT_PROBES` + `scanDataset` 里加一档**并同步** `serve.mjs`
   的 `probeRoot`，同时 §6.1 的「两处一致」断言会替你把关。**加完必须更新 §2 的布局表**
   并加一个 `check-layout.mjs` 场景。

### 6.3 改了扫描器/发现判据时（改动清单）

| 改了什么 | 必须同时做 |
|---|---|
| `datasets.config.json`（台账） | 无需改代码；重跑重建即可（serve 会在下一轮判定里自动重建） |
| `LAYOUT_PROBES` / `probeNamedLayout` | 同步 `serve.mjs` 的 `probeRoot`（`smoke` 会红）；更新 §2 布局表 |
| `contentProbePlanDoc` / `CONTENT_PROBE_MAX_BYTES` | 复核两条闸：体积（最慢的几个大 JSON 目录）+ 名字（`plan.side*` / `plan_trace*` 不进树）；更新 §2.4 边界 |
| `scanPlans` / `scanPortfolios` / `scanBattles` | 重跑 §6.1；核对 `manifest.discovery.unexpected` 与「树数」变化是否符合预期 |
| `serve.mjs` 的保鲜判据 | `VIEWER_SOURCE_FILES` 已含 `build-manifest.mjs`；改了 serve 本身记得重启服务 |
| `viewer.js` / `viewer.css` / `index.html` | **必须重建一次索引**（浏览器读的是 `_viewer/` 下的副本，见 §1 的 ⚠） |
| 任何新增旁档后缀 | 加进 `SIDECAR_SUFFIX_RE`（否则带 `planId`+`version`+`opening`+`rules` 的旁档会被当树） |

### 6.4 为什么这样设计（三道机械保证）

1. **发现是内容判定的，不是路径约定的**：只要有合法 `GamePlanV1` 落在 ≤4 层，
   不管目录叫什么都会被找到（`contentProbePlanDoc`）。
2. **「不索引」必须留痕**：`exclude[]` 把人工裁定写成带理由的数据，替代过去只写在
   README 散文里、随语料漂移的口头约定。
3. **台账是双向的**：`expectContentProbe[]` 让「本该被找到的没被找到」也会红
   （`discoveryAudit().missing`），不只是「多出来」会红。

三道里任何一道失效，`smoke.mjs` 都有一组断言盯着；`manifest.json` 的 `discovery` 段
把同一组事实落成数据，页面外（脚本、CI、交接）都能核对。

### 6.5 身份落档规范（模型轴 / 代际轴 / 层标签）

**「身份」= 查看器用来分组的那几个维度。** 它们要么来自树正文、要么来自旁档、要么来自路径，
**每一维都有且只有一个权威承载**；落在非权威位置上的身份，查看器读不到（这是 §2.4 第二修的直接教训：
5 个模型的实验把模型名只写进了目录名，于是侧栏塌成一个模型）。

| 身份 | 权威承载 | 落档方 | 硬性要求 |
|---|---|---|---|
| **r0 起草者** | `plan.author` | `cli/run-plan-author.ts`（`--author` / `--model`） | 必填。**`plan:reflect` 不得改写它**——它是 r0 的溯源，不是「本代产出者」 |
| **本代产出模型** | `<out>.harness.json` 的 `model` | `cli/plan-landing.ts` 的 `writeHarnessSidecars` | **凡把「模型」当自变量的实验，必须落这份旁档**（即走 agentic harness 路径，`--turns ≥ 2`）。实测限制：`tournament-48-flash` 的 r1..r3、`--turns 1` 的 one-shot 反思**都不落**旁档 ⇒ 那类产物只能回落 `plan.author`，仅当「r0 也是该模型起草」时才正确 |
| **代际** | 文件名 `.r<N>`，或目录名 `gen<N>/` | author/reflect 的 `--out` 命名、编排器 | 二者至少一个。**只有 `gen<N>` 形态的目录会被代际轴识别**（`run<N>` / `r<N>` 目录是**重复运行**，折进去会让同 gen 的树撞 `tree.key`——`control/run1..3` 就是这种） |
| **层 / 标签** | 文件名 `general.*.json` / `single.<label>.json` | plans / portfolios 命名约定 | 无则 `layer=general`、`label=null`；`plan.c1.json` 这类批跑命名不产出 label（路径就是分组坐标） |
| **单元** | 目录全路径（相对 plans 根） | 目录布局 | 末段是 `gen<N>` 的目录**不算**单元层次（§2.4） |

**查看器侧（消费方）口径**：`model = harness.model ?? plan.author`；`authorModel = plan.author`
（两者不同时树头出「起草 X」徽章）；`gen = 文件名 r<N>`，文件名没说（`genExplicit === false`）时用
`gen<N>` 目录名补；`unit` = 目录全路径去掉末段 `gen<N>`。全部由 `smoke.mjs` 的模型轴/代际轴
断言组钉住（§2.4 回归断言）。

**三条禁止 / 已知边界**（都要在实验设计时就避开，不要事后补救）：

1. **禁止把模型身份只放进目录名**。`loop/<模型>/`、`models/<模型>/` 这类路径**不参与**模型轴
   （查看器刻意不读目录名：`plans/qwen-max/` 里的 author 是 `qwen3.8-max-0902`，按目录名建轴会把
   同一个模型拆成两个）。必须同时落 `<out>.harness.json`——这正是 §2.4 那 60 棵树的修法。
2. **禁止把代际只放进非 `gen<N>` 的目录名**（`run<N>` / `week<N>` / `round<N>`）。代际轴只认
   文件名 `.r<N>` 与目录名 `gen<N>`；其余目录名一律当单元（有意为之，见上表）。
3. **混合形态会被模型轴切开**：若一条代际链的 r0 由 A 起草、r≥1 由 B 反思，两代会落到不同模型组，
   ⓪ 变更面板缺席。构建器**会报**（`modelSplitKeys()` → 日志 `⚠` + `manifest.datasets[].modelSplits`），
   smoke 断言全库为空；要保住链路，就让该链的产出模型唯一（或让 r0 也由 B 起草）。

**现状限制（列出以免被当成「已经支持」）**：`--turns 1` 的 one-shot 反思没有「本代产出模型」的
机读承载（只有 `<out>.prompt.txt` / `.transcript.jsonl`）。两个出路：(a) 用 `--turns ≥ 2`；
(b) 后续增量把 model 写进 `plan.sampling`——`sampling` 不进 planId（H12），但要同步
`validateGamePlan` 的 sampling schema，**本批未做**。在那之前，多模型对比实验一律用 (a)。
