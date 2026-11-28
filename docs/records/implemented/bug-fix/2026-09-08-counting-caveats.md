# Agent Note: oracle-free harness 已知计数偏差（第 1–15 条读数口径）

Status: implemented

## Problem

`packages/gi-agent/docs/oracle-free-harness-metrics.md` §10 开头这 15 条是按日期追加的读数口径修正流水（最早 2026-09-08），却长期驻留在现行口径文档里。审阅数据的人需要的是「今天怎么读」；每条的历史成因、修复前后对照与口径断层说明属于记录层，把它留在口径文档里既抬高篇幅，也让「现行口径」与「变更史」混成一份。

## Decision

以下为 §10 第 1–15 条的原文（编号、数字、行内标记与口径未改；个别措辞按 `docs/terminology-zh.md` 与写作规范统一）：

1. **chooseActive 单候选不再计 fallback**（2026-09 修复）：单候选记 `noDecisionSpace`（`fallbackUsed=false`、无 fallbackPolicy），兜底率不再被无决策空间条目抬高；**修复前的旧 trace 数据仍含这类条目**，跨代对比旧数据时注意口径断层。
2. **全方法 vs action-only 口径**（§2）：batch summary 的 fallbackRate 分母含 opening 类决策点；反思期 fullDigest/declareEnd 占比只算 action。跨文件对比时先对齐口径。
3. **静态回放覆盖上界（2026-09-19 F1/F2 重写）**（§8 / §10.22）：匹配矩阵仍是**覆盖上界**（只求 when + 序列字段按 0/none 求值；相位维度不再并集进链），但 **2026-09-19 之前的回放矩阵含相位并集幻影读数**（phase 规则 hits/shadowed 不可信、跨代不可比、作废处理）；旧注记"thenMiss 类断言恒 ineffective/no-target"**自本批起失效**——`no-target` 改按 `attribution` 二分（`trace` = 从未作答、可信；`static` = 只是没看到），when 面不变的 revise 仍读 `ineffective` 属预期，非 bug。
4. **threat 打包降级**（§3.4）：生产构建下上界字段可能静默变 undefined，此时"零威胁"不可信，burstReady/burstP 仍可用。
5. **patch/draft 覆盖已由确认闸消除**（2026-09 修复，§8）：全量稿覆盖累计 patch 需 `overwritePatches: true`，采纳后 patch 计数归零；但**修复前的旧 run** 仍可能出现 `patches>0` 而产出不含 patch 内容，解读旧 harness.json 时注意。
6. **author repair 默认值已对齐**（2026-09 修复）：注释与代码均为默认 2（≤3 次尝试）；`--no-thinking` 可关闭思考（默认开）。
7. **空计划检查的含义**：0 规则不是"空树合法"而是硬错误（修复环节曾出现 LLM 连续失败后吐空壳通过校验）。
8. **fallback 推荐口径收窄**（2026-09）：author prompt 与 patch 协议改为二选一（conservative / declare_end，不再推荐 baseline——它遮蔽规则未覆盖的场景）；但 `validate`/`plan-patch` 仍接受 baseline（旧计划兼容），统计上无法区分"旧计划声明"与"新起草误用"。
9. **卡面校核不查动态伤害**（2026-09-08；**2026-09-19 部分失效，见 §10.25**）：~~`.do()` 闭包/条件 `increaseDamage`/非字面量参数产生的伤害与治疗一律标 `dynamic` 跳过~~ ——现口径：① `.do()` 闭包内的**字面量** `c.damage(DamageType.X, N)` / `c.heal(N)` 已收录（不再算 dynamic）；② 真正的 dynamic 变体（非字面量参数）**不再整腿跳过**——`then.damage_min` 超出其字面量下界 + 2 时落**信息级 finding**（文案含 `informational, not necessarily wrong`），锚点侧落 `unchecked`。仍**不**校核：非字面量造成的增量本身、反应加成算术与效果含义（v1 范围外），故模型仍须自查这些部分。
10. **卡面校核的费用闸是启发式**（2026-09-08）：闸值**低于**卡面费用 = 骰面刚好满足闸值时动作无法执行（thenMiss 风险，强信号但非"死规则"证明——闸值可被更高骰面满足）；闸值**高于**费用即报"可疑"（哪怕只多 1 个：可能记错，也可能是为后续动作预留骰子），解读时以 `message` 的措辞区分，勿把 over 类 finding 当作确定错误。`dice.<e>`（不含 omni）与 `dice.omni` 单元素闸不参与比较（避免把"最低保障"误判为费用断言）。**2026-09-19 增补（c2，与 §5.6 同源）**：under 类 finding 现在先判该规则 `when` 是否**同条件点名列减费来源**——匹配到则降级为 informational 文案（`below card-face cost, but the rule names a cost-reduction source — verify the reduction actually covers this action …`，**不含 `suspected cost mistake`**）；未匹配才保留本条的强信号。**解读纪律**：`equipped.<tag>` 形态、`hand.countAttached.*`、`== false` / 数值比较形态**不在降级覆盖清单**（已知限制，宁漏不误判），因此读到 `suspected cost mistake` 时**先核对 when 的减费来源写法**（尤其装备类减费源）再判定为记错；over 类判据不受 c2 影响（预留骰含义仍成立）。
11. **卡面校核数据源边界**（2026-09-08，同日去资产化）：真值唯一来源 = `card-face-table` 对 `packages/data/src` 的本地静态扫描（零网络）。已知边界：源码无 `.costXxx` 调用的条目（秘传牌只有秘传费、`.reserve()` 预留卡、prepared/特殊技能）与 0 费卡（料理生成牌、元素共鸣）费用腿静默跳过——秘传费不占骰、预留卡无实装，实测与旧资产口径一致（180 个空费用条目中仅 11 个秘传牌在资产侧有费，且均为不占骰的秘传费）；`card_def_id`/角色不在任一侧牌表、技能类型无法解析时同样静默跳过（存在性归 validate，lint 不重复报）；`then.skill_def_id` 另做存在性校核（必须属于己方任一角色的技能，需 ctx.deck，缺失时跳过）。`ctx.assets`/`ctx.data` 字段已删除。**2026-09-19 增补（c1 费用修正证据表）**：同一事实表另出 `CardFaceDef.costMods?{deducts,attaches,effectless}`（三标志全假 ⇒ 不写键）+ 查询接口 `CardFaceTable.costModsOf?`（**可选方法**，缺 ⇒ 按"无证据"降级、不降级 finding、不抛错）+ commons 硬编码小表 `COMMONS_ATTACHMENT_COST_MODS` / `attachmentCostModsOf` / `hasCostMods`。扫描边界（与费用/伤害真值同族，仍零网络零资产）：只扫**本定义块内**的标识符，**不跟随** `.combatStatus(Handle)` 一类实体引用——裁定之时 330006 自身块内无匹配，其无效化由生成的战斗状态 300003 承担（300003 块内 `c.attach(IneffectiveWhenPlayed, …)` 匹配到 `attaches`）；证据用途是"该卡**可能**产生修正"（宁宽勿漏），与 ③④ 遇 `anyOf` 整组跳过的"宁漏不误判"分工不同。消费方 = §5.6 的 under 降级 / 赋能跳腿与 §6 的 anchor `cost-mismatch-reducible`（后者另含手牌附着词表的 `deducts`）。
12. **同种子反事实判据的盲区**（2026-09-08）：配对匹配数取自逐局 trace 的逐条目规则身份（`matchedRule` + `phaseId` 拼键，与 `perRuleHits` 同口径）——旧格式/脱敏 trace 缺该身份、或配对局两侧该规则全零匹配时判据降级为"不可用"并回落胜率区间（note 注明原因），此时数值修订仍可能被胜率区间的噪声吞掉。此外该判据只看得见**被修订规则自身**的匹配变化：修订若把动作路由给了别的规则（匹配转移、总量不变），配对差值≈0 → `inconclusive`；效应落在规则之外（改的是别的规则的行为、或经反应/装备间接生效）同理不可见，须结合胜率区间与 thenMiss 旁证解读。
13. **thenMiss 三分（2026-09-13）对旧数据的解释边界**：① 2026-09-13 之前的 trace/summary **没有** `thenMissAvailability`/`perRuleThenMissAvailability`（更无 preview-filtered 字段），跨代对比时旧代只能按"全部归 constraint"的旧口径读——**不能**把"旧代 availability=0"当作"旧代没有可用性落空"；要分类旧语料需用新代码按同 config 重跑（确定性可复现，见 `output/compression-ab-20260911/_reconcile/` 与 `output/_reconcile-thenmiss-20260913/`）。**注意**：trace/summary 不落当时的候选集，故分类**无法事后静态复算**——重跑批跑（零 LLM、同 seed 确定性）是唯一口径正确的重分类方式；重跑前应先核对 `perRuleThenMiss` / `perRuleHits` / 胜负与归档 summary 逐键相同，作为"只有分类改变"的前置证据。② 同一规则键在同一决策点出现两次（同 scope 同 priority 的重复规则，键本就相同）时，两个子集按**多重集**去重：constraint 数 = 逐键 `perRuleThenMiss − perRuleThenMissAvailability − perRuleThenMissPreviewFiltered`，逐键不小于 0。③ **消融臂判据（§9）已改 constraint 口径（2026-09-13 落地）**：`thenMiss 归零` 主判据改用 **constraint-miss**（= 总量 − availability − preview-filtered，逐键下界 0），`--top` 排序主信号同口径；旧产物（无子集字段）回落总量并在 note 标注 legacy。改动前的记录（现行历史）：2026-09-13 之前主判据用总量，"纯粹因可用性落空 **或预览落空** 消失"导致的 thenMiss 下降会被误判 `supported`——**跨 2026-09-13 的 ablation-report 不可直接对比**（旧报告无 `thenMissBasis`，其 supported/refuted 结论须按总量口径重读或用新代码重跑）。对账样例（`output/compression-ab2-20260913/treatment/batches/d0/r0`）：`global:14` 总量 643 全部是 availability 落空（constraint = 0）——总量口径下"643→0"判 `supported`，constraint 口径下主判据不生效（回落胜率区间，N=20 且胜率无变化 → `inconclusive`）；真信号 `global:12`（总量 655 / availability 215 / constraint 440）两口径都判 `supported`（该对账已固化为单测 `ablate-criteria.test.ts` 的"对账"describe）。④ **constraint-miss 仍不是"死规则"的同义词，但假阳性面已大幅收窄（2026-09-13）**：两个已知的**非缺陷**落空类别——**(a) `kills: true` / `damage_min` 预览筛选型**、**(b) 只写 `card_tag`/`require_tag` 而候选里没有带该 tag 的牌**——已分别改判 `preview-filtered-miss` 与 `availability-miss`（判据 §3.2 表 ⑤⑥，`classifyThenMissKind` 引入 `ctx`）。重分类对账（`output/_reconcile-thenmiss-20260913/reconcile-report.md`，treatment d1 r0/r1/r2 重跑，`perRuleThenMiss` 与归档逐键相同）：
    | 代 | 重分类前 availability + constraint | 重分类后 availability + preview-filtered + constraint |
    |---|---|---|
    | d1 r0 | 1419 + 955 | 1859 + **482** + **33**（余项 = `global:6` target:1605 24 次 + `global:7` target:1602 9 次，**真 target 错配**） |
    | d1 r1 | 2229 + 1037 | 2755 + **511** + **0** |
    | d1 r2 | 2209 + 991 | 2701 + **499** + **0** |
    即"d1 constraint 的 88~100% 来自 4 条宽规则"这一假阳性读数已被吸收：`global:1`（`kills:true`，482~511 次）落入 preview-filtered，`global:31`/`phase:early_game:40`/`phase:early_game:42`/`phase:mid_game:50`/`global:58`（`card_tag: weapon/ally/place`，440~613 次）落入 availability。**仍会落 constraint 的**：`target` 类动态条件（分类器不评估 target 含义，宁漏不错）、以及一切无法机械判定的情形。

14. **mulligan 空条目整条移除（2026-09-13）——条数口径断层**：`autoRepairPlan` 的 P5 规范化从"只删空键、条目必留"改为"空 `{}` 键一律视为不存在，删空键后两键皆无则整条移除条目"（§5.7）。**修复前的稿子与修复后的产物 mulligan 条数可能不同**，因此 `mulliganBoilerplate`（P5 计数，按修复前原稿）、mulligan 条数类观察量与跨代 trend 的对照在跨 2026-09-13 的语料上不可直接比。另一面：`validate` 的 "mulligan rule needs keep or toss" 判据同步把 `{}` 当不存在（`hasMulliganSelector`），**不经 autoRepair 的裸稿**里 `{keep:{}}` / `{toss:{}}` 现在会报 issue（此前静默过闸）。P5 的回注文案（`pattern-stats` 的 `mulligan-boilerplate` finding + `# Repetition stats` 段 P5 行）已同步为"删空键；若条目再无 keep/toss 选择器则整条删"，避免模型只删键、留下撞 validate 的残留条目。
15. **author 侧 lintPlan 回注（2026-09-13）——计数口径扩展**：author 三条路径（one-shot / candidates / harness）现在都会跑 `lintPlan` 并把 findings 回注（§5.7 / 设计文档 §2.2 表）。对既有指标的影响：① `issueHistogram.lint` / `counters.lintFindings` / `cardFace` / `repetition` / `sequence` 现在**包含 author 侧**的 lint findings（此前只有 reflect 侧；`sequence` 自 2026-09-19 起另可能包含 ⑥f latch，见 §6 / §10.24）；② harness 路径的纯 lint 回注轮计入 `droppedAttempts`（`rejected[].reasonCode = "lint"`，`detail` 为回注原文），`issueHistogram` 的 `deadRule`/`format`/`closedSet` 不受污染（走 `advisoryIssues`，见 §7.1）；③ **author 侧自 2026-09-19 起改为带 ctx（cardFace + deck）**：author 三路径（one-shot / candidates / harness）现在同样产出第 ④ 类 card-face findings，并**计入 `--repair` 回注重试**（预算耗尽仍写入文件，lint 是 warning、不阻断的口径不变）⇒ 本条此前"author 侧不传 lint ctx → 第 4 类卡面数值校核在 author 路径不产出（只有 ①②③⑤），故 `cardFace` 计数的增量只可能来自 reflect"的表述**自本批起失效**；④ `--compression-prompt off` 时 ⑤ repetition findings 在 author 侧同样不产出（`PlanLintOptions.repetition` 门控），控制臂的 `repetition`/`repetitionFixed` 仍恒为 0。

## Alternatives considered

原文未记录备选。这 15 条是历批修复沉淀下来的存量口径，逐条只写修正后的判据与口径断层提醒，没有记录当时被放弃的方案。原文中仅存的取舍说明保留在 `## Decision` 的逐字正文内：第 8 条「fallback 推荐口径收窄」写明不再推荐 `baseline` 的理由（它遮蔽规则未覆盖的场景），第 9 条写明了「部分失效」的旧口径与被替代后的范围。

## Consequences

- 本文件的逐字原文是该批口径的唯一真源；`oracle-free-harness-metrics.md` §10 只保留摘要表与指向本文件的链接。
- 跨代对比必须遵守各条注明的口径断点（如 2026-09-13 的 thenMiss 三分与 mulligan 条数断层、2026-09-19 的静态回放矩阵重写）：断点两侧的数字不可直接相减。
- 「卡面校核」相关条目（第 9–11 条）描述的是 lint/锚点断言的范围边界，代码演进后以现行实现为准；记录只解释当时的边界。
