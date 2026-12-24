// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * prompt 口径测试（无 oracle 自进化臂 S-M1 验收：engine-only 反思全程无 oracle
 * 字样进入 prompt，transcript 可机检——系统提示词是其最大组成部分，在此闸住）。
 *
 * ⚠️ sha 基线的复核纪律（§6.7「不可复核的断言 = 没写」）与 2026-09-18 重钉：
 * 本文件钉住的 14 条系统提示词 sha16 基线**全部可独立复核**（命令见 OFF_BASELINE
 * 注释末尾的「复核命令」段）。2026-09-18（P2-4「"this round" 错简写清尾」）基座
 * `plan-schema-spec.md:6` 的 turn 作用域措辞被改正 ⇒ off 态字节随之变化，旧的
 * 「off 态逐字节 == 压缩改造前的形态」恒等式**自此失效**（语义内容未变，仅作用域
 * 措辞）；仍然有效的是四条**结构性** parity 恒等式（各自的 parity 用例机检）。
 *
 * ⚠️ 2026-09-19 重钉（第五次 =「费用修正传递链路」批次）：**14 条 sha16 全部再动**
 * （基座 `plan-schema-spec.md` 新增第 17 行 "Cost assertions are written against the
 * printed card-face cost, not the price actually paid." 一行 ⇒ 所有档都拼基座），
 * 另加 `rule-economy.md`（压缩 on 通道）与 `sequence-fields.md`（序列 on 通道，
 * 三个手牌附着字段）。断点原因与逐条对照见 OFF_BASELINE 注释末尾的 2026-09-19 段；
 * 本轮 sha 与 2026-09-18 一样**不**承载语义变化的唯一证据（语义 = 卡面费用 vs 实付费用的
 * 口径修正，仅措辞/字段清单变化，判定口径本身由各自的单元测试机检）。
 *
 * ⚠️ 2026-09-18 重钉（第六次 = 收尾波 3b；本批日期取自 `date`，同批代码注释里 P1-/P2-
 * 批次戳记为 2026-09-19/20，sha 集合以各档常量的值为准）：**14 条 sha16 全部再动** ——
 * ① 基座 `plan-schema-spec.md:16` 的 `opp.threat` 条目两处最小改（`maxDamage` 定义补
 * 可见增伤源；成本偏差句改写为「可见板面减费已计入 / 不可见手牌与行动级减费仍排除、
 * 故仍下偏」）⇒ 三档旗标态都拼基座；② `sequence-fields.md`（序列 on 通道）新增三个
 * SEQUENCE 形态（`combatStatus.has.<defId>` / `(summons|supports).<defId>.var.<name>` 的
 * 单 visible 变量限制 / `.nightsoul` 的 absent = 0）；③ `reflect-system.md` 与
 * `reflect-system-engine-only.md` 的 fullDigest legend 补 `<engine-pick>` 说明。
 * `--decision-discipline` 的 8 条片段 sha **未变**（片段文件本轮零改动）。
 *
 * ⚠️ 2026-09-20 重钉（第七次 = P2-8/P2-9「机制传递审计」批次）：**14 条 sha16 全部再动**
 * ——唯一断点 = 基座 `plan-schema-spec.md`：① 第 27 行 `opening.mulligan[]` 条目补 `when`
 * 说明；② 新增一条 `opening.mulligan covers the initial switch only`（中层 switchHands 不适用
 * 起手规则）；③ 新增 `selectCard` 段（规则写法 + choose 语义 + 归因键 `opening:0`）。
 * 三档旗标态都拼基座 ⇒ 全部再动。本轮 sha 与 2026-09-19 一样**不**承载语义变化的唯一证据
 * （语义由 plan-player-io.test.ts / validate.test.ts 的新用例机检：mulligan when 真/假、
 * 中层隔离 note、selectCard 命中/未命中/tag/多规则序）。
 *
 * ⚠️ 2026-09-19 反事实条款批（`--decision-discipline` 条款扩展，**上列 14 条系统提示词 sha
 * 基线零变化**）：新增第 7 条 `cf`（author 片段 `prompts/decision-cf.md` + reflect 片段
 * `prompts/decision-cf-reflect.md`），**追加**到 `DECISION_CLAUSE_ORDER` 末尾、不进
 * `BUNDLE_CLAUSES`。⇒ `on` 仍是旧 5 条（作者/反思两态字节不变）、off 态占位行语义未动
 * ⇒ 上列 OFF_BASELINE / ON_BASELINE / PATCH_BASELINE / V2_BASELINE 全部**逐字保留**。
 * 本批唯一被重钉的是文件末尾「decision-discipline 条款集」describe：全 7 条的 sha16+len
 * 换新值、逐条款表加 `cf` 行，并把 `on`（旧 5 条）的 sha16+len **双钉**为不变证据。
 *
 * ⚠️ 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次；证据与口径 =
 * `output/opp-estimate-plan-ab-20261004/REPORT.md` §5.1/§5.4 行动项 2）：**唯一断点 = 基座
 * `plan-schema-spec.md`** 的封闭字段清单——在 `opp.hand.hasCardP` 条目之后新增**一行指针**
 * `opp.estimate.*`（五字段：`remaining.<category>` / `response.<bucket>` / `holdP.<defId>` /
 * `revealed` / `unseen`；语义 = 明牌表先验 + 公开揭示跟踪，未注入对手牌表时恒 undefined ⇒
 * 条件恒假，详见 field_reference 模块）。动机：§5.1 证实受测模型当年 0 采用 `hasCardP`，
 * 结构原因 = 该字段与 estimate 组**只躺在按需索取的 field_reference 模块里**，one-shot 臂
 * 恒不可见；`author-system.md` 无字段总述段（词表只在基座内）⇒ 本批**不动 author-system.md**。
 * 基座是三档旗标态共同拼入的 ⇒ **14 条 sha16 基线全部再动**（OFF 三条只随基座动；ON / V2 /
 * PATCH 各档随基座 + 各自通道片段动），另**连带重钉**三处同源重复断言（`v1 臂 == 缺省` 2 条、
 * 脚本开关 describe 的「验收①」14 条、patch describe 的 10 条、decision-discipline 的
 * `off 态隔离` 1 条）与 `--option-sequences on` 臂的 12 条 `SCRIPT_ON_BASELINE`（同基座）；
 * `--decision-discipline` 的 8 条片段 sha **零变化**（片段文件未动，`on` 的 7e3d1639f977e39b
 * 仍是本批的不变证据）。旧值 → 新值逐条见各常量行的 2026-10-04 注记。
 * ⚠️ 本批**不修**既有 3 条 parity 红测（`序列设施` 两条 + `起草形态 V2` 一条）——那是
 * 分支在途 prompt 改造的遗留，与本批断点无关（本批只加一行，不改占位行删除语义）。
 *
 * ⚠️ 2026-10-04 晚 ②批：opp.estimate worked example 入闭集（同批次口径延续；证据 =
 * `output/opp-estimate-plan-ab-20261004/updated-chain/REPORT-shuizao.md` §采用率/§5、
 * `updated-chain-huosai/REPORT-huosai.md` §2.3/§6）：两侧复测一致证明**一行指针不足够**
 * ——`opp.estimate.*` 采用率 0/5 与 0/2（`hasCardP` 同为 0；huosai 侧 `moduleRequests.total=0`
 * ⇒ 放在按需模块 `field-reference.md` 里的 worked example **完全未触达**），而闭集里
 * `opp.threat.*` 有整段**带数值处方**的文案（"start from >= 0.5"）。两报告给出同一最小改动
 * 建议：把 estimate 的可写闸范例（est2 的 4.6 型）**直接写进恒定注入闭集**。
 * 本批变更 = 基座 `plan-schema-spec.md` 在 estimate 条目**紧邻下一行**新增一条 blind-spot
 * 处方 + 最小 worked example（threat 上界结构性不含对手隐藏手牌增伤 ⇒
 * `lethal == false ∧ opponent.active.energy >= $opponent.active.maxEnergy ∧
 * opp.estimate.holdP.<对手牌表增伤 defId> >= 0.2` ⇒ 防守动作；`response.burst >= 0.3` 同形；
 * defId 必须取自对手牌表详情段，编造 = undefined = 死规则）。基座三档共拼 ⇒ **14 条 sha16
 * 基线再次全部再动**，另连带重钉三处同源重复断言与 12 条 `SCRIPT_ON_BASELINE`；
 * `--decision-discipline` 8 条片段 sha **仍零变化**（7e3d1639f977e39b 二次作为不变证据）。
 * ①批值 → ②批值逐条见各常量行/组注的 ②批注记。既有 3 条 parity 红测照旧不动。
 *
 * ⚠️ 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款（证据 = 两侧 Round 3 报告
 * `updated-chain/REPORT-shuizao.md`「## Round 3」/ `updated-chain-huosai/REPORT-huosai.md`
 * 「# Round 3」）。②批把 estimate 推进了考虑集（reasoning 提及 2/2，r3s2 还因它索取
 * field_reference），但采用率仍 0/2，两个新拦路点：
 *  ① **L461 误读句**（火赛 r3s2 原文引用后判「when 禁止引用对手 defId」⇒ 放弃整族）——
 *     该句在**首轮 user 消息**里（`cli/run-plan-author.ts` 的 `buildUserPrompt` 两处，
 *     非系统提示词），实测约束只作用于 then/opening 的**动作 id**（探针：when 里的
 *     `opp.estimate.holdP.<对手 defId>` / `opp.hand.hasCardP.<对手 defId>` 全 PASS）。
 *     本批把两处措辞收窄（Single 路径明示 when 可以且应当引用对手牌表 defId；General 路径
 *     保留「when 仍受稳健性纪律约束」以免与 General 层纪律冲突）。
 *  ② **同形顶替**（水早 r3s2 用 `opp.threat.burstP` 顶替范例的 holdP 腿，恰好绕开 estimate
 *     唯一增量）——基座 `plan-schema-spec.md` L15 行末追加反例句：burstP/burstReady/lethalP
 *     是纯费用/板面侧估计、结构性不含手牌，替代 holdP/response.* 即放弃只有 estimate 能给的
 *     hand-content likelihood。
 *  ③ 顺带核对：General 层「must not reference a single opponent's defIds … to constrain when」
 *     的适用范围**确认仅限 General 层 unknown-opponent 起草**（author-system.md 的 bullet 标签 +
 *     本节标题「applies only with --opponent-set (General) / --opponent-deck (Single)」），
 *     在 author-system.md:38 与 harness-protocol-author.md:44 各加半句限定防 Single 语境误读；
 *     `cli/author-opponent-set.ts` 的 GENERAL_ROBUSTNESS_DISCIPLINE **未动**（仅 General 路径注入，
 *     段标题已自带范围限定，且其断言用例 `author-opponent-set.test.ts:81` 保持绿）。
 * ⇒ 基座 + author 面同时动 ⇒ **14 条 sha16 基线第三次全部再动**，连带重钉三处同源重复断言与
 * 12 条 `SCRIPT_ON_BASELINE`；`--decision-discipline` 8 条片段 sha **第三次零变化**。
 * 既有 3 条 parity 红测照旧不动。
 *
 * ⚠️ 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清（证据 = 两侧 Round 4 报告
 * `updated-chain/REPORT-shuizao.md`「## Round 4」§R4.4/R4.8 与
 * `updated-chain-huosai/REPORT-huosai.md`「# Round 4」R4.3/R4.7）。③批后采用率仍 0/2，
 * 但断点已换层：shuizao r4s2 写出处方 3 合取项中的 **2 项**（`global:36` =
 * `burstReady == true ∧ ¬satied ∧ lethal == false → 莲花酥`，**独缺 estimate 腿**），
 * huosai r4s2 在思维链里**完整设计**出 `holdP.311303 >= 0.25` 的防守闸却**三稿全丢**
 * （reasoning 有、raw 全 0）——两报告结论一致：**否定式条款（"Never substitute…"）只能防
 * 「替换」，防不住「省略」**，需要肯定式要求；另有 r4s2 的适用性误判（"Since I don't know
 * which opponent is active, use generic threat fields"）需一句澄清。
 * 本批变更 = 基座 `plan-schema-spec.md` **L15 行末在反例句之后追加**：①肯定式要求
 * （known_deck / mirror 起草中，中段防守规则——上界不报警 `lethal == false` 但对手爆发可能
 * 就绪时的换人/料理/减伤——**必须含至少一个 `opp.estimate.*` 合取项**；只有 `opp.threat.*`
 * 的中段防守 = **不完整规则**）；②适用性澄清（`holdP` / `response.*` 是**手牌级**读数，
 * 与对手当前出战角色**无关**，不得以"不知道对手谁出战"为由省略）。L15 由 944 → 1650 字符
 * （仍短于同节 threat 条目 1935）。基座全档共拼 ⇒ **14 条 sha16 第四次全部再动**，连带重钉
 * 三处同源重复断言与 12 条 `SCRIPT_ON_BASELINE`；`--decision-discipline` 8 条片段 sha
 * **第四次零变化**（7e3d1639f977e39b 第四次作为不变证据）。既有 3 条 parity 红测照旧不动。
 * ⚠️ 本批**不动 `fields-lint.ts`**：⑫ 类 lint（estimate-blindspot）由另一子代理并行实现
 * （shuizao R4.8 第 5 条 / huosai R4.7 第 3a 条），本批只做提示词面 + sha 重钉。
 *
 * ⚠️ 2026-10-05 重钉（L1-3/L1-5 K1b「声明式价值表 + 加权 tie-break」批次）：**唯一断点 = 基座
 * `plan-schema-spec.md`**——① `then` 的内联 schema 补 `"scoreWeights"` 键；② 新增两条 bullet：
 * `scoreWeights`（可选加权 tie-break：缺省 = 旧路径逐字节；隐式权重 = 旧公式；`clamp` / `killBonus` /
 * `cost` / `feature` 的闭词表 `preview_damage`·`clamped_damage`·`cost`·`kills`·`clamped_kills`·
 * `prefer_reaction`·`declared_value`·`discard_rank`；分数分解进 `chosen` 行尾 ` [score …]`）与
 * `values`（顶层价值表，仅经 `declared_value` 特征进分）。基座是三档旗标态共同拼入的 ⇒
 * **14 条 sha16 全部再动**，连带重钉三处同源重复断言（`v1 臂 == 缺省` 2 条、脚本开关 describe 的
 * 「验收①」14 条、patch describe 与 decision-discipline 的 off 态隔离 1 条）与 12 条
 * `SCRIPT_ON_BASELINE`；`--decision-discipline` 8 条片段 sha **零变化**（片段文件未动，
 * 7e3d1639f977e39b 仍是本批不变证据）。本批**未新增/删除任何 section**，只加两行 bullet + 一处内联键
 * ⇒ 四条结构性 parity 用例（off == on − 压缩片段 / 序列片段 / v2 片段 / 纪律拼装）全部照旧通过。
 *
 * ⚠️ 2026-10-09 重钉（L1-10「记忆依赖策略（计数 / 历史）」批 = 整局计数 F6）：**唯一断点 =
 * 序列 on 通道 `prompts/sequence-fields.md`**——① 标题补 `whole-game counters`；② 新增一组
 * 「整局（match-scoped）计数」词条：`self.cardPlayedThisGame.<card defId>` /
 * `self.tuningsThisGame` / `opp.cardPlayedThisGame.<card defId>`（作用域 = 整局，回合切换与换局
 * 均**不清零**；`opp.*` 只数对手**可见**的打出/弃置）；③ 写作纪律句补一句「flag 是布尔、说不了
 * "两次"，要跨回合的历史读数用计数」。**该片段只进 sequence on 臂** ⇒ 变化的只有 sequence on
 * 的 9 条（ON 三条 + V2 四条 + PATCH 的 on/on 两条），**off 三条（OFF_BASELINE）与 PATCH 的
 * off/off 两条逐字节不变**；连带重钉三处同源重复断言（`v1 臂 == 缺省` 1 条、脚本开关 describe
 * 的「验收①」14 条、V2 describe 与「closed set 一致性」1 条）与 `SCRIPT_ON_BASELINE` 的 10 条
 * （其 patch-*-compression-off 两条 = sequence off ⇒ 不变）；`--decision-discipline` 8 条片段
 * sha **零变化**（片段文件未动，7e3d1639f977e39b 第五次作为不变证据）。
 * 为什么改在 sequence on 通道而不是只改 `field-reference.md`：后者是 harness 按需模块，
 * one-shot 臂（`--turns 1`）恒不可见 ⇒ 只写在那里等于字段在主管道不可达（先例 = 2026-10-04
 * opp.estimate 批的 §5.1 结论）；词表进 on 通道后由 `SEQUENCE_MARKERS` +
 * 「on 态：三变体都含序列设施章节」用例机械钉住。**段落结构零新增/删除**（只在既有 bullet 组内
 * 加条目）⇒ 四条 parity 用例照旧全绿。
 *
 * ⚠️ 2026-10-09 重钉（L1-6「反事实 / 可回滚的段规划」批 = **调和可达性字段**）：断点与上一批
 * 同源——**只有序列 on 通道 `prompts/sequence-fields.md`**（新增「Tuning reachability」字段组：
 * `self.canAfford.<skill defId>.withinTunings.<K>`（boolean，`chooseDice` 精确支付 + 归属角色
 * 充能腿 + `min(K, 手牌数)` 预算）/ `dice.canReach.<element>Omni.withinTunings.<K>`（number，
 * ≤K 次调和内可达的元素+万能最大枚数）；另加写作纪律一句与一条段闸范例）。
 * ⇒ 变化的仍只是 sequence on 的 9 条（ON 三条 + V2 四条 + PATCH 的 on/on 两条），
 * **off 三条与两条 off/off patch 值逐字节不变**（本批的第 2 次不变证据）；连带重钉三处同源重复
 * 断言与 `SCRIPT_ON_BASELINE` 的 10 条；`--decision-discipline` 8 条片段 sha 零变化。
 * `prompts/field-reference.md`（harness 按需模块）同批新增同名字段的详细手册（含 ⑪ 条常见死规则）
 * ——**不进**这 14 条 sha，理由同上段。
 *
 * ⚠️ 2026-10-09 重钉（L1-9「跨角色 / 跨回合的全局资源预算（带价分配）」批 = 骰预算段 +
 * `self.diceSpentThisTurn`）：本批的断点**第一次同时落在基座与 on 通道**——
 * ① **基座** `prompts/plan-schema-spec.md` 新增 `budget` 段 schema（顶层 `budget.perTurn[]`
 * 的 when/diceMax 语义、硬闸口径、与 `values` 的配套说明）；基座是**三档旗标态共同拼入**的
 * ⇒ 14 条基线**全部再动**；
 * ② 序列 on 通道 `prompts/sequence-fields.md` 在同一 bullet 组内新增
 * `self.diceSpentThisTurn` 词条（本回合净支出；调和记 0）⇒ `SCRIPT_ON_BASELINE` 12 条
 * **全部再动**。
 * 与 L1-10 / L1-6 两批的关键差别：那两批只动 on 通道，故 `patch*HarnessCompressionOff`
 * （序列 off）当时是**不变证据**；本批基座也动 ⇒ **这两条也变**（`621493514fd3bb5e` →
 * `4f4154af35b46a38` / `4ee96074e138f015` → `a3d5fd16718be59d`）。本批的"不变证据"只剩
 * `--decision-discipline` 的 8 条片段 sha（片段文件未动，`7e3d1639f977e39b` 第六次作为
 * 不变证据）。`prompts/field-reference.md`（harness 按需模块）同批新增同名字段的手册条目
 * 与一条常见误区——**不进**这两组 sha，理由同上段。
 *
 *
 * ⚠️ 2026-10-09 重钉（L1-4 解决方案 2「claim 支持结果指标」批）：**唯一断点 = 两个 reflect
 * 模板**——`prompts/reflect-system.md` 的 Discipline 一条与 `prompts/reflect-system-engine-only.md`
 * 的 numeric-check 条之后各补**结果指标族** claim 范例（`plan.winRate >= 3` = 配对 ΔWR（pp）/
 * `plan.avgRounds <= -0.5` = 配对 Δ回合）与「由配对闸求值、非即时」的纪律句（合并时记
 * `deferred`，事后由 strength gate 或离线回填结算；不得改写成散文）。
 * 作者侧模板（author-system / harness-protocol-author / candidates-*）、基座与两条 on 通道片段
 * **零改动** ⇒ 变化的只有 **8 条 reflect 派生基线**（OFF 两条 / ON 两条 / PATCH 四条；
 * PATCH 的 off/off 两条也动 = 模板是 patch 与非 patch 的共同基座，压缩 / 序列旗标都不遮蔽它），
 * 14 条里恰有 6 条不动（OFF.author / ON.author / V2 四值）——这是"模板级文案不泄漏进 author 臂"
 * 的机械证据；`--decision-discipline` 8 条片段 sha **零变化**（片段文件未动，`7e3d1639f977e39b`
 * 第七次作为不变证据）。连带重钉三处同源重复断言：「验收①」8 条 reflect 值、
 * decision-discipline 的 `off 态隔离` 2 条 reflect 值、`SCRIPT_ON_BASELINE` 的 8 条 reflect 值。
 * 新文案由本文件「L1-4-2 文案」用例 + `mesh-claims.test.ts` 的结果指标族用例机检
 * （prompt 只给范例；语法 / 求值口径的单一来源仍在 `mesh-claims.ts`）。
 *
 * 逐条对照（旧 → 新；OFF / ON / V2 / PATCH 四常量）：
 *   OFF.author `973bf6c14e103780` → `c9257bab6514ff38`；
 *   OFF.reflectOracle `cf04073d14c0eaaa` → `5f90d3f72d9431c9`；
 *   OFF.reflectEngineOnly `cde301256536d907` → `097d0993b50fcd74`；
 *   ON.author `eba4f18eb0ade4f4` → `422a5fc2285d4ac2`；
 *   ON.reflectOracle `d794bbcfab60c530` → `e515d179141381f4`；
 *   ON.reflectEngineOnly `690d45f289ffea5c` → `ffe4ad38fa21cd02`；
 *   V2.author `2921adc45571f581` → `f3c117d354309c7c`；
 *   V2.authorHarness `f71e7617bc3ecaee` → `9d18da171270171e`；
 *   V2.authorCandidates `cd12a965fc57bac9` → `f4a765a870a6af8a`；
 *   V2.authorCompressionOff `fdb7f274ce6dbcdd` → `1a878dab824e7e02`；
 *   PATCH.oracleHarness `a3a5c757b9996f63` → `22655477dba3dc54`；
 *   PATCH.engineOnlyHarness `3c3172f70445a3e9` → `1afaccfa74f5ea8f`；
 *   PATCH.oracleHarnessCompressionOff `3ca5df0364249bdd` → `de514c1bed40401e`；
 *   PATCH.engineOnlyHarnessCompressionOff `66c40bba1cc10f76` → `e910f1db85dd0e09`；
 *   `SCRIPT_ON_BASELINE` 12 条（旧 → 新）：`18d815bf6e6e152d` → `6c8092f1df752782`、
 *   `31aeee1ff4d7299c` → `91ebe8bd950b5e34`、`2668983d78823486` → `d72f578554ee318d`、
 *   `195f5a9456d37760` → `55c98d0a9c0f6390`、`ee54490f414e6791` → `4ae1907acf69b4f4`、
 *   `4c8e0338deab2674` → `dc5ba2279e400369`、`8471ec79e451f1cb` → `1d5fb3918c25f9f5`、
 *   `59bb88bdd85c9909` → `8644103dc4c14bc5`、`14234d0172d4bbcc` → `391b6de6a58eaff0`、
 *   `5b8e234cbbc9298b` → `1c3181c15d7cd861`、`621493514fd3bb5e` → `4f4154af35b46a38`、
 *   `4ee96074e138f015` → `a3d5fd16718be59d`。
 * L1-4-2（本批 2026-10-09）逐条对照 —— OFF.reflectOracle `5f90d3f72d9431c9` → `1b20bf01baa23614`；
 *   OFF.reflectEngineOnly `097d0993b50fcd74` → `96a5034aaada5b2a`；ON.reflectOracle
 *   `e515d179141381f4` → `15f1b640384bd0f2`；ON.reflectEngineOnly `ffe4ad38fa21cd02` →
 *   `c43557fcfa4523a6`；PATCH.oracleHarness `22655477dba3dc54` → `bad26e26f78ddf02`；
 *   PATCH.engineOnlyHarness `1afaccfa74f5ea8f` → `4db56045bf22f99b`；
 *   PATCH.oracleHarnessCompressionOff `de514c1bed40401e` → `948feccb06ae9e58`；
 *   PATCH.engineOnlyHarnessCompressionOff `e910f1db85dd0e09` → `c18f11d908db1a3c`。
 *   SCRIPT_ON_BASELINE 的 8 条 reflect 值：reflectOracle `4ae1907acf69b4f4` → `e417cf7d03b1b12e` /
 *   reflectEngineOnly `dc5ba2279e400369` → `1b077b1486f4efdd` /
 *   reflectOracleCompressionOff `1d5fb3918c25f9f5` → `06c9d22daeb0f4cc` /
 *   reflectEngineOnlyCompressionOff `8644103dc4c14bc5` → `d6fff8684dc7c288` /
 *   patchOracleHarness `391b6de6a58eaff0` → `610aef2f3f268f39` /
 *   patchEngineOnlyHarness `1c3181c15d7cd861` → `7b6f96c1bb96b849` /
 *   patchOracleHarnessCompressionOff `4f4154af35b46a38` → `fff8f9e02ee4318a` /
 *   patchEngineOnlyHarnessCompressionOff `a3d5fd16718be59d` → `466ae84cc45eccb6`。
 * 本批 sha 与 L1-10 / L1-6 两批一样**不**承载语义变化的唯一证据：语义（预算闸的滤除口径、
 * 净支出计数、调和记 0）由 `plan-budget.test.ts` 的 16 条用例机械钉住
 * （schema / 计数口径 / 硬闸 / 端到端配额违规 = 0）。
 *
 * 2026-10-09 第十一次重钉（L1-8 收尾批 · plan-schema-spec.md 闭集补 threat 新字段）：
 * 基座 plan-schema-spec.md 第 18 行 threat 条目扩写——新增 `maxDamageWithinActions.<N>`
 * （N=1..3，N=1≡maxDamage、N=2≡maxDamageAfterSwitch、N=3 收两换后爆发）与
 * `lethalPPost`/`burstPPost`（静态 ⊕ opp.estimate 后验的受控融合）两个指针 + 最小范例
 * （修复 field_reference 模块 4000 字符截断导致新词条在默认 harness 路径不可达的阻塞，
 * 修复路径 (b)，operator 裁定）。基座被三档共拼 ⇒ **26 条基线全动**（OFF/ON/V2/PATCH 14 +
 * SCRIPT_ON 12），DD 8 片段零变化（片段文件未动，第八次作为不变证据）。
 * 逐条新值即常量区当前值；旧值 = 上一批（L1-4② 批）注记里的新值，链式可溯。
 *
 * ⚠️ 2026-10-11 重钉（**修复批②：顶层段 patch op + claim 纪律统一**，证据 =
 * `output/l1-integration-battles-20261010/OBSERVATIONS.md` §2/§6/§10 + 本批实测
 * `output/l1-integration-battles-20261010/fix2-budget-op/`）：本批 prompt 面改动三处——
 *  ① `harness-patch-reflect.md`：op 表新增 **`revise_budget` / `revise_values`** 两行
 *     （顶层段整段替换，`null` = 删段）、新增 "## Plan-level sections" 与
 *     "## Where a claim goes" 两节、纪律句补「顶层段 = 强度预测的挂点」；文件头「A patch op
 *     rewrites …」与 portfolio 的 layer 纪律句同步；
 *  ② 两个 reflect 模板（`reflect-system.md` / `reflect-system-engine-only.md`）：第 6 行
 *     "each with a one-sentence falsifiableClaim"（= 归档 `prompt.txt:8` 的 mandatory）与
 *     结果指标条改为统一口径「有指标才写；强度预测挂到承载该修订的 op；写不出就进
 *     justification/reason 并**省略**」；
 *  ③ 两个 `harness-protocol-reflect*.md` 的 `falsifiableClaim remains mandatory` 条
 *     （= 归档 `prompt.txt:395`）同口径改写——**这是本批唯一动到清单外文件的地方**，
 *     理由 = 该 mandatory 条正是矛盾的另一端（`harness-patch-reflect.md` 的 omit 纪律
 *     `prompt.txt:428/524` 与之逐字对立），不改它矛盾仍在；四段口径现完全一致。
 * sha 影响面：**14 条里 8 条动**（OFF/ON 的 reflectOracle/reflectEngineOnly + PATCH 四值；
 *  author 六条 = OFF.author / ON.author / V2 四条**零变化**，作「模板级文案不泄漏进 author 臂」
 *  的机械证据），`SCRIPT_ON_BASELINE` **8 条 reflect 值动、author 四条不变**，
 *  `--decision-discipline` 8 片段 sha **零变化**（片段文件未动，第九次作为不变证据）。
 *  连带重钉两处同源重复断言（「验收①」8 条 reflect 值 / PATCH 交叉钉住 4 条 reflect 值）。
 *  旧 → 新（14 条基线）：OFF.reflectOracle `683fee477269d3dc` → `6a3a28632f2de5d5`；
 *  OFF.reflectEngineOnly `23a8f7d966e9e145` → `19259d28410c568d`；
 *  ON.reflectOracle `1f92d3e77b585834` → `6ce64474e3579bb7`；
 *  ON.reflectEngineOnly `97d3ac2abf0dacc7` → `6405a3d300956144`；
 *  PATCH.oracleHarness `b354538b28fd7f49` → `5e4d1b7dea2d5338`；
 *  PATCH.engineOnlyHarness `79a0c55422f40143` → `70e2ed125da5295d`；
 *  PATCH.oracleHarnessCompressionOff `61548367e349cfa8` → `ed00a7b5ed6902b9`；
 *  PATCH.engineOnlyHarnessCompressionOff `f7384071d37bebd3` → `6b9e350e4a519ab1`。
 *  `SCRIPT_ON_BASELINE` 8 条 reflect 值（旧 → 新）：`ec58eef70856987f` → `9bc3567682a60406` /
 *  `81f6586d27764774` → `da9bb058c33008ae` / `abf1cf2daebf42d4` → `8cf7f61a5a58837b` /
 *  `232a0069295c74b0` → `19b535869660b295` / `72ea0c110209e398` → `5917ca0a3c324140` /
 *  `051e0b56d47c2b38` → `c8f644fea19b0959` / `969433fee505fa95` → `a451074c64c1767e` /
 *  `930f7146d6454029` → `cb1d7ed0f9ca82ec`。
 * ⚠️ 2026-10-20 重钉（本批 = late-play P2「打出时机纪律」）：**只有 author 侧 10 个值动**
 * （OFF.author / ON.author / V2 四值 / SCRIPT_ON 四值，另 PATCH 与「验收①」复列同步换新）；
 * **reflect 六值 + decision-discipline 八条片段 sha 零变化**（断点唯一 =
 * `prompts/author-system.md` 末尾新增 `# Play-timing discipline` 一节：事件牌规则必须回答
 * 「它的窗口在本回合还剩吗」，字数刻意压到 ~10 行——提案 §9 的教训条款是「字段给了 ≠
 * 会被用」，提示词边际收益实测≈0，主体是 fields-lint 第 ⑭ 类 `play-timing` 的机械回注）。
 * 旧 → 新：OFF.author `7eb0e0ba5d4463b0` → `0705de0aa854ee92`；
 * ON.author `eb481eefe943ae60` → `4f9775cfcc07da08`；
 * V2.author `a401876a33b3e691` → `25e08ae2acee6886`；
 * V2.authorHarness `c5093bfec40f7ce4` → `b712159594f646a0`；
 * V2.authorCandidates `307ed5b7ff6eb9af` → `c71d6cec86ad03ba`；
 * V2.authorCompressionOff `577b35a73d2e4ad9` → `b4d98cab3747ea4f`；
 * SCRIPT_ON.author `59beddc53033ca07` → `4fd50345b9507096`；
 * SCRIPT_ON.authorHarness `a41cf5a5ae566261` → `a81ad70fbaa2c8d2`；
 * SCRIPT_ON.authorCandidates `ea0f965f1a8afefc` → `3038a079aa729fb2`；
 * SCRIPT_ON.authorCompressionOff `4a10ad9b16966b30` → `66e1aa15dd01f705`。
 * PATCH 四条（`5e4d1b7dea2d5338` / `70e2ed125da5295d` / `ed00a7b5ed6902b9` / `6b9e350e4a519ab1`）
 * 含 author 基座，故同步换新（reflectSystemPrompt 主档两条 **不动**，是「断点在 author」的
 * 交叉证据）。复核命令仍见 OFF_BASELINE 注释末尾「复核命令」段 ③。
 *  **sha 不承载语义**：op 语义（set/replace/remove + `null` 删段 + 合并后过同一份 validate）
 *  由 `plan-patch.test.ts` 的 `revise_budget / revise_values` describe 机检；claim 通道
 *  （op claim → `deferred` → 闸/离线回填）由同文件的 mesh-claim 用例与
 *  `output/l1-integration-battles-20261010/fix2-budget-op/` 的真机探针机检。
 *
 * ⚠️ 2026-10-22 重钉（**「后台料理 / combatFood」批**，证据 =
 * `output/plan-oneshot/_benchfood-probe-20261022/REPORT.md`「建议的最小修复」3）：本批 prompt
 * 面改动两处，**首次同时动到基座与 decision-discipline 片段**：
 *  ① 基座 `plan-schema-spec.md`：`self.characters.<defId>.satied` 条目补**后台喂养模板**
 *     （`self.characters.1404.satied == false` + playCard 333003 + `target: 1404`）与
 *     「饱腹落在**被喂**的角色身上、不在出战角色身上」一句；`playCard` target 条目补
 *     「**全体生效牌（combatFood 类 333011 / 333012，及一切无逐目标候选的牌）不得写 target**」
 *     （机制 = 这类牌引擎只产出 `targetIds` 恒空的候选 ⇒ 数字 target 永远匹配不上）；
 *  ② `decision-discipline.idem.md` 的 idem 表 food 行：`self.active.satied == false` →
 *     `self.characters.<target defId>.satied == false`（饱腹条件作用于**目标角色**）。
 * sha 影响面：基座被三档旗标态与补丁臂共拼 ⇒ **14 条基线 + 12 条 `SCRIPT_ON_BASELINE`
 * 全部再动**（author 侧也随基座动）；**`--decision-discipline` 的「8 片段 sha 零变化」证据链
 * 在此终止**（`DD.idem` / `DD.on` / `DD.all` 三值换新，`DD.on` / `DD.all` 的长度也变
 * 6504→6846 / 10572→10914；其余 5 条片段确认**未变**，可作 idem 是本批唯一片段断点的证据）。
 * 连带重钉两处同源重复断言（「验收①」14 条 / PATCH 交叉钉住 10 条）。
 * 旧 → 新（14 条基线，旧值 = 本批之前的常量值）：OFF.author `0705de0aa854ee92` →
 * `6c1dd0f877dbb370`；OFF.reflectOracle `6a3a28632f2de5d5` → `3368c996ea88b660`；
 * OFF.reflectEngineOnly `19259d28410c568d` → `6a617cd196eac9aa`；ON.author `4f9775cfcc07da08`
 * → `f23a871fef3e404c`；ON.reflectOracle `6ce64474e3579bb7` → `21219d9798dbb81f`；
 * ON.reflectEngineOnly `6405a3d300956144` → `b9a48333c090ff8e`；V2.author `25e08ae2acee6886`
 * → `ddd3c8e2127e37fb`；V2.authorHarness `b712159594f646a0` → `461ec127bb1cbfa9`；
 * V2.authorCandidates `c71d6cec86ad03ba` → `0a73a657f0192918`；V2.authorCompressionOff
 * `b4d98cab3747ea4f` → `3049ef2e7a65ed6f`；PATCH.oracleHarness `5e4d1b7dea2d5338` →
 * `23a82e4646f7a933`；PATCH.engineOnlyHarness `70e2ed125da5295d` → `e85416b9cb4b04ab`；
 * PATCH.oracleHarnessCompressionOff `ed00a7b5ed6902b9` → `404e0d512da0083c`；
 * PATCH.engineOnlyHarnessCompressionOff `6b9e350e4a519ab1` → `bfd8127843361c86`。
 * `SCRIPT_ON_BASELINE` 12 条（旧 → 新）：author `4fd50345b9507096` → `2e93541d5145d9c2` /
 * authorHarness `a81ad70fbaa2c8d2` → `40a120e924e15156` / authorCandidates `3038a079aa729fb2` →
 * `8cae83bdbb0bbbeb` / authorCompressionOff `66e1aa15dd01f705` → `9b7f677af4827704` /
 * reflectOracle `9bc3567682a60406` → `9d32116aa6c65ddd` / reflectEngineOnly `da9bb058c33008ae`
 * → `76960c3a0567daca` / reflectOracleCompressionOff `8cf7f61a5a58837b` → `79050eda5b88e646` /
 * reflectEngineOnlyCompressionOff `19b535869660b295` → `95125becacf868fd` / patchOracleHarness
 * `5917ca0a3c324140` → `402d70d850fc9465` / patchEngineOnlyHarness `c8f644fea19b0959` →
 * `74f14a57916c0be6` / patchOracleHarnessCompressionOff `a451074c64c1767e` → `7430a6346bb0760a` /
 * patchEngineOnlyHarnessCompressionOff `cb1d7ed0f9ca82ec` → `7e1643879facbf5f`。
 * `DD.idem` `3ccedf31ea62b98a` → `2ad8e48701eddb0f`；`DD.on` `7e3d1639f977e39b` →
 * `2de68de77b7155ad`；`DD.all` `ac4e042c6cab4cf1` → `c4d30ef1b73550f7`（长度同步换新）。
 * **sha 不承载语义**：本批语义由 `validate.test.ts` 的「combatFood 死规则检测」三例
 * （combatFood+target ⇒ hard issue / 普通 food+target ⇒ 通过 / 无 data ⇒ 跳过）、
 * `action-match.test.ts` 的 `targetDefIds` 新键用例、`evidence-extract.test.ts` 的
 * `playCard … →1404` 渲染用例机检。
 *
 * ⚠️ 2026-10-23 重钉（**P2 提示词批**，能力差距排查 CG-L4-01 / CG-L4-02 / CG-L1-04 / CG-L2-02）：
 * prompt 面改动三处——① 基座 `plan-schema-spec.md:18` 与 `harness-patch-reflect.md:91` 的
 * `$self.active.health` → `$self.active.hp`（`.health` 不在字段白名单，照抄即写出恒假条件）；
 * ② 基座 `playCard` target 条改机制描述（不再列全体生效料理的卡号：`combatFood` 类 = 打牌技能
 * 没有逐目标 getter ⇒ 引擎只产出一个 `targets` 为空的候选，写数字 target 永远不匹配；单目标料理
 * 例子也不再列号），同条补支援牌口径（数字 target = 被顶替的支援定义编号，仅支援区满时有候选；
 * 未满时候选无目标 ⇒ 规则不匹配），并把数字 target 的契约句改成「角色定义编号，支援牌例外」；
 * ③ 基座 `useSkill` target 条补「匹配只看主伤害目标（对手出战），波及后台的伤害不进比较集合、
 * 无法用 `then.target` 表达」（本轮只写限制，不改匹配），`kills/damage_min` 条补「`damage_min`
 * 大于该技能实际预览伤害 ⇒ 过滤永不满足，会以 `preview-filtered` thenMiss 出现在读数里，取值以
 * 见过的预览伤害为准」（本轮不加静态上界）。断点 = 基座（三档旗标态与补丁臂共拼）+ 一个 reflect
 * 片段 ⇒ **14 条基线 + 12 条 `SCRIPT_ON_BASELINE` 全部再动**；`--decision-discipline` 8 条片段
 * sha **零变化**（片段文件未动，`2ad8e48701eddb0f` / `2de68de77b7155ad` / `c4d30ef1b73550f7`
 * 继续作为不变证据）。
 * 旧 → 新（14 条基线）：OFF.author `6c1dd0f877dbb370` → `9d6d8fc48e8fb061`；OFF.reflectOracle
 * `3368c996ea88b660` → `f079848e1deb7339`；OFF.reflectEngineOnly `6a617cd196eac9aa` →
 * `4fe2640faf8ebb48`；ON.author `f23a871fef3e404c` → `e72f06f864980d92`；ON.reflectOracle
 * `21219d9798dbb81f` → `39d7f989232d385e`；ON.reflectEngineOnly `b9a48333c090ff8e` →
 * `c6d26c87b37b73c6`；V2.author `ddd3c8e2127e37fb` → `8a2c659929c31878`；V2.authorHarness
 * `461ec127bb1cbfa9` → `8220fe31910b6ee1`；V2.authorCandidates `0a73a657f0192918` →
 * `983a6027577eaadd`；V2.authorCompressionOff `3049ef2e7a65ed6f` → `3564858033096d62`；
 * PATCH.oracleHarness `23a82e4646f7a933` → `584d2be2f8691f74`；PATCH.engineOnlyHarness
 * `e85416b9cb4b04ab` → `d4e236db98a01407`；PATCH.oracleHarnessCompressionOff `404e0d512da0083c`
 * → `9c6d9152439311cd`；PATCH.engineOnlyHarnessCompressionOff `bfd8127843361c86` →
 * `158e6ecb6b7b8bfb`。
 * `SCRIPT_ON_BASELINE` 12 条（旧 → 新）：author `2e93541d5145d9c2` → `1b93e07bc4724774` /
 * authorHarness `40a120e924e15156` → `e30e8a9b6eb56f88` / authorCandidates `8cae83bdbb0bbbeb` →
 * `2df8fb62ed85aa52` / authorCompressionOff `9b7f677af4827704` → `3aba0a6d5ac7f7ae` /
 * reflectOracle `9d32116aa6c65ddd` → `5d58255ce456f6ad` / reflectEngineOnly `76960c3a0567daca`
 * → `fe3840cb2924927a` / reflectOracleCompressionOff `79050eda5b88e646` → `07393aa15a53040e` /
 * reflectEngineOnlyCompressionOff `95125becacf868fd` → `9647b2ee48aef15b` / patchOracleHarness
 * `402d70d850fc9465` → `64dcb0a8f9df26c3` / patchEngineOnlyHarness `74f14a57916c0be6` →
 * `75b4e1f57ecd79a3` / patchOracleHarnessCompressionOff `7430a6346bb0760a` → `c0d00a7a4036838d` /
 * patchEngineOnlyHarnessCompressionOff `7e1643879facbf5f` → `5fca68707d34957e`。
 * **sha 不承载语义**：本批语义由 `prompt-field-drift.test.ts` 的 CG-L4-01 两条用例
 * （提示词无未知字段 / 不再出现 `self.active.health`）与 `plan-prompts.test.ts` 的文案用例机检；
 * validate 侧对支援牌数字 target 的放行由同批另一位负责代码的改动与其测试承担。
 *
 * ⚠️ 2026-11-09 重钉（**B8 座位字段 + D1 剩余行动窗口批**；本批只重钉，不改语义）：
 * **唯一断点 = 基座 `prompts/plan-schema-spec.md`** 新增一条 `Seat facts` bullet
 * （`self.side` / `self.firstMoverThisRound` 两个静态字段 + 求值要求
 * `seatPairs: true` ∧ `alternateFirstPlayer: true`）。基座被三档旗标态与补丁臂共拼
 * ⇒ **14 条基线 + 12 条 `SCRIPT_ON_BASELINE` 全部再动**，连带同源重复断言三处
 * （`验收①` 14 条、V2 describe 5 条、`locked`/closed-set 与末尾 1 条）同步换新。
 * **`prompts/field-reference.md` 同批新增 `self.side` / `self.firstMoverThisRound`（B8）
 * 与 `self.canActAgainThisTurn`（D1）三段手册，但它是 harness 按需模块、不进这 26 条 sha**
 * ⇒ 本批 sha 变动与 D1 无关，只由 B8 的基座一行引起。
 * **晋级依据（内容合法，非意外漂移）**：`fields.ts:269`（`canActAgainThisTurn` 入静态闭集）、
 * `:282`（`self.side` / `self.firstMoverThisRound` 入静态闭集）、`:435-443`（`self.side`
 * 取 `ctx.side`；`firstMoverThisRound` 由回合起始快照派生）、`:531`（`canActAgainThisTurn`
 * 求值 = 双方均未 declareEnd ∧ 骰池非空）；`seat-fields.test.ts`（34 处）、`seat-gate.test.ts`
 * （`seatPairs` + `alternateFirstPlayer` 硬闸）、`plan-replay.ts`（静态回放缺快照 ⇒ undefined ⇒
 * 条件恒假）；`plan-schema-spec.md` 的 bullet 与 `field-reference.md` 手册逐条与实现一致
 * （含「不按 seed 反推先手」「undefined 三情形」「`== false` 也为假」三条边界）。
 * 故本批属**文档追平已落地能力**，不撤销任何字段文档，也不放宽任何门控
 * （闸本身由 `seat-gate.test.ts` 机检，不由 sha 承载）。
 * 14 条基线（旧 → 新）：`4dcb3d81fda91fc0` → `e9fdf8d1833ef5d4`（OFF.author） / `819d551e978557e9` → `c52597522d1bb88d`（OFF.reflectOracle） / `fff1f548edae8371` → `d4d057b20e67c7d8`（OFF.reflectEngineOnly） / `a87a00c7187c5688` → `ddb45b299cdd9390`（ON.author） / `5c10e3ec0b4112ec` → `456eaffae0975b6e`（ON.reflectOracle） / `5ceeec58c7004617` → `79a408416cd1a9ef`（ON.reflectEngineOnly） / `8f8e3e43bac822f4` → `89b67f76d38332f2`（V2.author） / `24160d2e4917ae93` → `949fca71062c9458`（V2.authorHarness） / `329e57c1922605c7` → `678baf312144adee`（V2.authorCandidates） / `2d75cd642c727352` → `9248f179de6913ce`（V2.authorCompressionOff） / `15e959d6bc367897` → `cb20fe800379b88e`（PATCH.oracleHarness） / `1126aa3f0ebd26bf` → `08e16fd7b69a635d`（PATCH.engineOnlyHarness） / `17d6e90c1bc89143` → `94f067e2cafbb12b`（PATCH.oracleHarnessCompressionOff） / `778625c10a102eb5` → `4783a4a5e79aa9cd`（PATCH.engineOnlyHarnessCompressionOff）。
 * `SCRIPT_ON_BASELINE` 12 条（旧 → 新）：`84a41a277b4659e7` → `784d9b00687fbe9a`（author） / `2148a663413e7f55` → `c1f65885604b56d7`（authorHarness） / `1dee5281ad8f624d` → `7569447a5e0b222b`（authorCandidates） / `64964c52d391a436` → `d6999e7f1f66d15f`（authorCompressionOff） / `ce7399fbe0c560b3` → `a24ec0dcff0f393b`（reflectOracle） / `db92df64b6d4c487` → `6a37d5900446d640`（reflectEngineOnly） / `c72a6d729c0b0ef3` → `1d44007fb59f90e0`（reflectOracleCompressionOff） / `fc37aad1ef768204` → `36792fb48e5c1389`（reflectEngineOnlyCompressionOff） / `af1985715d9051a8` → `5a4549e112536437`（patchOracleHarness） / `d100279e9915ee83` → `87781f68fe64466c`（patchEngineOnlyHarness） / `68e923f939bdd407` → `11873fe83e9078b6`（patchOracleHarnessCompressionOff） / `e6aaeb9ab44c1cf6` → `e42de003c50ec515`（patchEngineOnlyHarnessCompressionOff）。
 * `--decision-discipline` 的 8 条片段 sha **零变化**（片段文件未动，作本批的不变证据）。
 */

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  D6_LABEL_GENERAL_CROSS_GROUP,
  D6_LABEL_GENERAL_THIS_GROUP_ONLY,
  D6_LABEL_SINGLE_THIS_GROUP,
} from "../d6-labels.js"
import { evaluateMeshClaim } from "../mesh-claims.js"
import {
  REFLECT_SYSTEM_PROMPT,
  REFLECT_SYSTEM_PROMPT_ENGINE_ONLY,
  AUTHOR_SYSTEM_PROMPT,
  CHAIN_RULE_REF_ADVICE,
  DECISION_CLAUSE_ORDER,
  PLAN_SCHEMA_SPEC,
  V3_CLAUSES,
  authorSystemPrompt,
  authorSystemPromptFor,
  buildAuthorSystemPrompt,
  buildCandidateReviewSystemPrompt,
  buildCandidatesSystemPrompt,
  buildReflectSystemPrompt,
  composeDecisionDiscipline,
  formatPromptSidecar,
  parseCompressionPromptMode,
  parseDecisionClauses,
  parseOptionSequencesMode,
  parseSequenceFieldsMode,
  parseStrategyForm,
  planSchemaSpec,
  reflectSystemPrompt,
  substNumber,
  substPlaceholder,
  task9PromptText,
  v3ClauseDrift,
  V4_CLAUSES,
  V4_REWRITE_APPENDIX,
  applyV4AuthorOverlay,
  applyV4ReflectOverlay,
  applyV3PromptFixes,
  v4ClauseDrift,
} from "./plan-prompts.js"
import {
  formatRouteAuditEvidenceSection,
  validateRouteAuditCommand,
  type RouteAuditEvidence,
} from "./route-audit.js"

const PROTOCOL = { maxTurns: 6, moduleBudget: 12, perTurnModules: 4, maxPatchOps: 8 }

describe("reflect prompt 的 evidence 变体", () => {
  it("engine-only 系统提示词无任何 oracle 字样（one-shot 与 harness 全组合）", () => {
    expect(REFLECT_SYSTEM_PROMPT_ENGINE_ONLY).not.toMatch(/oracle/i)
    expect(buildReflectSystemPrompt(true, PROTOCOL, false, "engine-only")).not.toMatch(/oracle/i)
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only")).not.toMatch(/oracle/i)
    expect(buildReflectSystemPrompt(false, undefined, false, "engine-only")).not.toMatch(/oracle/i)
  })

  it("engine-only 变体锚定机械指标（constraint-miss/coverage/win-rate interval/威胁读数）", () => {
    const p = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only")
    expect(p).toContain("thenMiss")
    expect(p).toContain("coverage")
    // patch 口径说明（PATCH_ENGINE_ONLY_NOTE，2026-09-13 英文化）：判据改 constraint 口径
    expect(p).toContain("win-rate interval")
    expect(p).toContain("constraint-miss going to zero")
    expect(p).toContain("opp.threat")
    // 零命中告警：引用注入段的实际英文段名（Zero-hit rule warning），非旧中文段名
    expect(p).toContain("Zero-hit rule warning")
    expect(p).toContain("turtling")
    // patch 口径说明：无 blunder 点属预期
    expect(p).toContain("no-target")
  })

  it("oracle 口径保持既有措辞（变体确实分叉）", () => {
    expect(REFLECT_SYSTEM_PROMPT).toMatch(/oracle/)
    expect(buildReflectSystemPrompt(true, PROTOCOL, false, "oracle")).toMatch(/oracle/)
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle")).toMatch(/oracle/)
  })

  it("占位符在两种口径下都被完全替换", () => {
    for (const p of [
      REFLECT_SYSTEM_PROMPT,
      REFLECT_SYSTEM_PROMPT_ENGINE_ONLY,
      AUTHOR_SYSTEM_PROMPT,
      buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only"),
    ]) {
      expect(p).not.toContain("{{PLAN_SCHEMA_SPEC}}")
      expect(p).not.toContain("{{GAME_RULES}}")
      expect(p).not.toMatch(/\{\{[A-Z_]+\}\}/)
    }
  })

  it("schema 封闭集合在两口径间一致（只换证据措辞，不改字段语义）", () => {
    const specOf = (p: string) => [...new Set(p.match(/opp\.threat\.[a-zA-Z]+/g) ?? [])].sort()
    expect(specOf(REFLECT_SYSTEM_PROMPT_ENGINE_ONLY)).toEqual(specOf(REFLECT_SYSTEM_PROMPT))
  })

  it("D6 路由标签三处逐字一致（d6-labels.ts ↔ 两变体；modules/reflect-portfolio 共用同一常量）", () => {
    for (const p of [REFLECT_SYSTEM_PROMPT, REFLECT_SYSTEM_PROMPT_ENGINE_ONLY]) {
      expect(p).toContain(D6_LABEL_GENERAL_CROSS_GROUP)
      expect(p).toContain(D6_LABEL_GENERAL_THIS_GROUP_ONLY)
      // prompt 文本里 `<label>` 写作转义形态（避免被当成标签）
      expect(p).toContain(D6_LABEL_SINGLE_THIS_GROUP.replace("<label>", "&lt;label&gt;"))
      expect(p).not.toContain("建议修")
    }
  })

  it("多候选起草/评审提示词：占位替换、载荷契约与路线纪律齐备", () => {
    const sys = buildCandidatesSystemPrompt(3)
    expect(sys).toContain("Candidate drafting mode")
    expect(sys).toContain("archetype")
    expect(sys).toContain("Route differentiation discipline")
    expect(sys).not.toMatch(/\{\{[A-Z_]+\}\}/)
    const review = buildCandidateReviewSystemPrompt(3)
    expect(review).toContain("route reviewer")
    expect(review).toContain("choice")
    expect(review).toContain("notes")
    expect(review).not.toMatch(/\{\{[A-Z_]+\}\}/)
  })

  it("patch 协议含 switch_route 段（换轴命令，仅替代路线参考段注入时可用）", () => {
    const p = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only")
    expect(p).toContain("switch_route")
    // 替代路线段的实际注入标题 = "# Alternative routes"（run-plan-reflect 首轮注入）
    expect(p).toContain("Alternative routes")
    expect(p).toContain("phase:<phaseId>")
  })
})

describe("占位符替换的 $ 特殊模式（2026-09-13 修复：$` 复制前缀 bug）", () => {
  const TEMPLATE = "HEAD\n{{X}}\nTAIL\n"

  it("substPlaceholder：替换串里的 $` / $' / $& / $1 / $$ 全部按字面量处理", () => {
    // 每个串都是 String.replace 的"特殊替换模式"：$` = 匹配点前整段、$' = 匹配点后整段、
    // $& = 匹配文本、$1 = 捕获组、$$ = 字面 $。字符串形态替换会被解释 → 输出被污染。
    const payloads = [
      "a$`b",
      "a$'b",
      "a$&b",
      "a$1b",
      "a$$b",
      // 真实事故形态：schema 第 27 行的 `^[A-Za-z0-9_-]+$` + 反引号
      "- `phaseId` charset is `^[A-Za-z0-9_-]+$` — use English ids",
    ]
    for (const payload of payloads) {
      expect(substPlaceholder(TEMPLATE, "{{X}}", payload)).toBe(`HEAD\n${payload}\nTAIL\n`)
    }
  })

  it("substNumber：数值占位同样走字面量路径（幂等 + 全量替换）", () => {
    expect(substNumber("a {{N}} b {{N}}", "{{N}}", 6)).toBe("a 6 b 6")
  })

  it("回归：含 `` $` `` 的 schema 行原样进入系统提示词，前缀不被复制", () => {
    // 按内容定位该行（不写死行号）：2026-09-19 基座新增「Cost assertions …」行后，
    // 该行已不再是第 27 行（split 索引 26）；写死行号会让这条回归护栏随无关增删而误报。
    const schemaLine = PLAN_SCHEMA_SPEC.split("\n").find((l) => l.includes("$`")) ?? ""
    expect(schemaLine).not.toBe("")
    expect(schemaLine).toContain("$`")
    for (const p of [authorSystemPrompt("off"), authorSystemPrompt("on"), reflectSystemPrompt("oracle", "off"), reflectSystemPrompt("engine-only", "on")]) {
      // ① 第 27 行完整（`` $` `` 处不被劈断）
      expect(p).toContain(schemaLine)
      // ② 模板前缀只出现一次（bug 会把 `# Role` 起头的整段前缀再插一份）
      expect(p.split("# Role").length - 1).toBe(1)
    }
  })
})

describe("压缩提示词（2026-09-11 冗余模式治理）", () => {
  const CJK = /[\u4e00-\u9fff]/

  it("author 系统提示词含 # Rule economy 节（在 # Planning advice 之前），且为纯英文", () => {
    expect(AUTHOR_SYSTEM_PROMPT).toContain("# Rule economy (hard requirements)")
    expect(AUTHOR_SYSTEM_PROMPT.indexOf("# Rule economy")).toBeLessThan(AUTHOR_SYSTEM_PROMPT.indexOf("# Planning advice"))
    for (const phrase of ["No cross-phase copies", "No unrolled clones", "No zero-information gates", "No id repetition", "never an empty `{}` counterpart"]) {
      expect(AUTHOR_SYSTEM_PROMPT).toContain(phrase)
    }
    const section = AUTHOR_SYSTEM_PROMPT.slice(AUTHOR_SYSTEM_PROMPT.indexOf("# Rule economy"), AUTHOR_SYSTEM_PROMPT.indexOf("# Planning advice"))
    expect(section).not.toMatch(CJK)
  })

  it("reflect 两变体：Discipline 追加三条 + Repetition stats 段说明", () => {
    for (const p of [REFLECT_SYSTEM_PROMPT, REFLECT_SYSTEM_PROMPT_ENGINE_ONLY]) {
      expect(p).toContain("Deduplication is a first-class revision goal")
      expect(p).toContain("Do not over-merge")
      expect(p).toContain("Reason budget")
      expect(p).toContain("If the input contains the `# Repetition stats` section")
      expect(p).toContain("authoritative for structure")
      // 证据段说明落在 # Decision-point evidence 章内（# Output format 之前）
      expect(p.indexOf("# Repetition stats` section")).toBeLessThan(p.indexOf("# Output format"))
    }
  })

  it("patch 协议含 # Deduplication with ops 节（N+1 ops 预算）", () => {
    const p = buildReflectSystemPrompt(true, PROTOCOL, true, "oracle")
    expect(p).toContain("# Deduplication with ops")
    expect(p).toContain("at most N+1 ops")
  })

  it("新增文案无中文（prompt 英文纪律；engine-only 变体仍无 oracle 字样）", () => {
    const patched = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only")
    const dedupStart = patched.indexOf("# Deduplication with ops")
    const newBits = [
      AUTHOR_SYSTEM_PROMPT.slice(AUTHOR_SYSTEM_PROMPT.indexOf("# Rule economy"), AUTHOR_SYSTEM_PROMPT.indexOf("# Planning advice")),
      // Discipline 追加三条（到末条 reason budget 结尾为止；其后紧跟 {{PLAN_SCHEMA_SPEC}} 展开）
      REFLECT_SYSTEM_PROMPT_ENGINE_ONLY.slice(
        REFLECT_SYSTEM_PROMPT_ENGINE_ONLY.indexOf("Deduplication is a first-class"),
        REFLECT_SYSTEM_PROMPT_ENGINE_ONLY.indexOf("do not restate when/then values in prose.") + "do not restate when/then values in prose.".length,
      ),
      REFLECT_SYSTEM_PROMPT_ENGINE_ONLY.slice(REFLECT_SYSTEM_PROMPT_ENGINE_ONLY.indexOf("If the input contains the `# Repetition stats`"), REFLECT_SYSTEM_PROMPT_ENGINE_ONLY.indexOf("# Output format")),
      // 只取新增节本体（其后是既有 portfolio 章节，含既有中文标签）
      patched.slice(dedupStart, patched.indexOf("## portfolio mode", dedupStart)),
    ]
    for (const bit of newBits) {
      expect(bit.length).toBeGreaterThan(0)
      expect(bit).not.toMatch(CJK)
      expect(bit).not.toMatch(/oracle/i)
    }
  })
})

describe("压缩提示词 A/B 开关（--compression-prompt on|off；控制臂）", () => {
  const sha16 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16)
  /** 四类压缩片段的独有锚点（off 态必须全部缺席） */
  const COMPRESSION_MARKERS = [
    "# Rule economy (hard requirements)",
    "No cross-phase copies",
    "Removing an availability gate is required",
    "Deduplication is a first-class revision goal",
    "Do not over-merge",
    "Reason budget",
    "If the input contains the `# Repetition stats` section",
    "authoritative for structure",
    "# Deduplication with ops",
  ] as const
  /**
   * off 态系统提示词的 sha256 前 16 hex（2026-09-13 首钉时 = "压缩改造前的形态" 的字节基线；
   * **2026-09-18 起该标签作废**，见本注释末尾的重钉段）。
   * 生成/核对：`pnpm exec gnx output/_refactor-20260913/verify-prompt-parity.mts`
   * （该脚本对改造前工作树快照做逐字节对账，报告落同目录 parity-report.txt）；
   * ⚠️ 该脚本对的是 **2026-09-13 的快照**，只在"基座零改动"时可用：现行复核一律走本注释
   * 末尾「复核命令」段（对当前工作树直接求值）。
   * ⚠️ 基座提示词（plan-schema-spec / game-rules / 模板本体）发生**非压缩**改动时这几个
   * 哈希会变——重钉时须在注释里写明**差异来源**（哪一行、为什么），再更新基线。
   * 2026-09-13 重钉（第二次）：modules/prompts 英文化，diff = 翻译行 only
   * （parity-report-20260913b.txt；工具 `verify-prompt-parity-20260913b.mts`：
   * reflectOracle 3 行 D6 标签 / reflectEngineOnly 5 行 = D6 标签 3 + 胜率区间·龟缩化 2，
   * author 未变）。
   * 2026-09-13 重钉（第三次）：修复 `$`` 替换语义 bug（`template.replace(占位符, 大段文本)` 的
   * 字符串形态把 plan-schema-spec.md 第 27 行的 `` $` `` 当成"匹配点前整段"，导致系统提示词
   * 前缀被整段复制进 schema 行中间、该行被劈断）。diff = **只删被复制的前缀块**（author 1840 字符、
   * reflectOracle 2746、reflectEngineOnly 5016；on 态同源更长），翻译行 0、意外 0
   * （parity-report-20260913c.txt；工具 `verify-prompt-parity-20260913c.mts` 用恒等式
   * `修复前 == 修复后 且 site 处 "$`" 换成 P` 机械证明唯一差异；任务 2 的英文化落在
   * anchor-system.md / 首轮 user 消息 / issue 回注，不进这三个 sha）。
   * 重钉前的 off 态才是 compression-ab2-20260913 控制臂的逐字节复现基线
   * （见 docs/oracle-free-harness-metrics.md §5.8）。
   *
   * 2026-09-18 重钉（第四次 = P2-4「"this round" 错简写清尾」）：
   *   变更 = prompts/plan-schema-spec.md:6 把 `actionsTakenThisTurn` 的 "actions your side
   *   has already taken this round" 改为 turn 作用域的正确措辞（turn = 本方一次连续行动权，
   *   换手即清零；与 prompts/field-reference.md 的权威口径一致），外加
   *   prompts/sequence-fields.md 的 round-scope / this round 措辞改为 turn-scope
   *   （后者只进 on 态）。`plan-schema-spec.md` 是**基座**（三档旗标态都拼它）⇒
   *   本文件 4 组 14 条 sha 常量全部随本轮变化。
   *   第二轮（同日，owner 拍板两条）追加：① `plan-schema-spec.md:6` 删掉 `plan.flag.*`
   *   字段指针（off 控制臂的封闭集合里没有该字段名，裸指针会诱导幻觉）⇒ 该行只陈述作用域事实，
   *   旗标引导由 on 臂的 sequence-fields 片段与 field-reference 模块承担；② `sequence-fields.md`
   *   的死示例清尾——慢动作 setup 的示例 `setsTurn` → `sets`（match-scope）+ reason 对齐
   *   field-reference.md §"Two complete example rules"/"Common mistakes"，并**保留一个合法的
   *   `setsTurn` 示例**（`elementalTuning` → skill 的同一窗口快速动作链），`self.skillUsedThisTurn.*`
   *   由「clean once-per-round gate」改为按 skill type 记的事实陈述 + 「技能是慢动作、换手即清，
   *   不能表达 once per round」。两处都在基座 / on 态通道内 ⇒ 14 条终值见下（第二轮再次全动）。
   *   第三轮（同日）：删掉 sequence-fields.md 例4（weapon → normal attack）里
   *   `self.cardPlayedThisTurn.322008 == false` 这个**空转守卫**（装备是慢动作、换手即清，
   *   判据在 payoff 时早已回到 false；留在教学示例里会被照抄）+ reason 收敛为一句
   *   （match-scope 旗标为主角，turn-scope 只留一句提醒）。只动 on 态通道 ⇒
   *   OFF 三条与 PATCH 的 off/off 两条**终值不变**，其余 9 条再动（见下）。
   *   ⚠️ **语义变化**：off 态自此**不再逐字节等于「压缩改造前的形态」**——该恒等式的前提是
   *   基座提示词零改动。语义内容不变（字段封闭集合 / 判定口径一字未动），只有作用域措辞被改正。
   *   现行有效的恒等式是四条**结构性** parity（本文件各自的 parity 用例机检）：
   *     ① off == on − 四个压缩片段（cutSection / cutList）
   *     ② on − sequence-fields/sequence-advice == off（压缩态取同值）
   *     ③ v2 − mesh-authoring/mesh-v2-spec == v1
   *     ④ 决策纪律拼装 ≡ 磁盘片段（intro + canonical 序 + "\n\n"）
   *
   * 2026-09-19 重钉（第五次 =「费用修正传递链路」批次）：
   *   变更 = ① 基座 `plan-schema-spec.md` 新增第 17 行（"Cost assertions are written against
   *   the printed card-face cost, not the price actually paid."，费用修正传递链路的口径行）
   *   ⇒ **三档全动**；② `rule-economy.md`（压缩 on 通道）改写费用/滤牌口径；
   *   ③ `sequence-fields.md`（序列 on 通道）新增三个手牌附着字段
   *   （`hand.attached.<attDefId>` / `hand.<cardDefId>.attached.<attDefId>` /
   *   `hand.countAttached.<attDefId>`）。
   *   ⇒ **14 条全部重钉**：基座正文三档都拼（含两个 off/off 臂）⇒ 无一幸免；
   *   `rule-economy.md` 另动压缩 on 的 9 条，`sequence-fields.md` 另动序列 on 的 9 条
   *   （详见下方各档常量）。
   *   （对照：`anchor-system.md` 是独立的 `ANCHOR_SYSTEM_PROMPT`，`field-reference.md` 只作
   *   harness 的 `field_reference` 模块注入，两者都**不进**这 14 条 sha；`run-plan-reflect.ts`
   *   的卡面 Note 属首轮 user 消息，同样不进。）
   *   ⚠️ 本轮另修一处**制品缺陷**（非本批代码引入，但足以让 parity 用例变红）：
   *   `plan-schema-spec.md` 末尾两行占位符的行尾被上游改写成了 CRLF（设计形态是正文 CRLF +
   *   这两行 LF，见 plan-prompts.ts 的 fillSequenceSection 头注）。2026-09-19 已把
   *   `@@SEQUENCE_FIELDS@@` / `@@V2_INTENT_SPEC@@` 两行行尾恢复为 LF（只改这 2 字节），
   *   本轮 sha 取自**修复后**的工作树。
   *
   * 2026-09-18 重钉（第六次 = 收尾波 3b）：变更 = ① 基座 `plan-schema-spec.md:16` 的
   *   `opp.threat` 条目两处最小改（`maxDamage` 定义补「对手板面上的可见增伤源」；成本
   *   偏差句改为「可见板面减费已计入 / 不可见手牌与行动级减费仍排除、故仍是下偏估计」）
   *   ⇒ 三档全动（基座都拼）；② `sequence-fields.md`（序列 on 通道）新增三个 SEQUENCE
   *   形态（`combatStatus.has.<defId>` / `(summons|supports).<defId>.var.<name>` 的单
   *   visible 变量限制 / `.nightsoul` 的 absent = 0）；③ `reflect-system.md` 与
   *   `reflect-system-engine-only.md` 的 fullDigest legend 补 `<engine-pick>`（引擎代选
   *   点不计入 coverage/fallback，不是覆盖缺口）。
   *   ⇒ **14 条全部重钉**：OFF 三条只随基座动；ON / V2 / PATCH 各档随基座 + 各自通道
   *   片段动（`--decision-discipline` 的 8 条片段 sha 未变）。逐条对照见各档常量注释。
   *
   * 2026-09-19 重钉（第九次 =「早柚多段伤害表示」审计修复批 P0-3）：变更 = **基座
   *   `prompts/game-rules.md` 的 `## Damage and reactions` 节**——新增「一次技能可产生
   *   多个伤害实例（含 prepared 后续技能）」段、per-damage-instance 结算语义（反应加成与
   *   `increaseDamage` 类增伤**按实例各结算一次**）与牌表 marker 图例
   *   （`base dmg … (+ dynamic bonus)` / `prepared: …` / `dmg +N (per damage instance)`），
   *   并把 Kill estimate 公式改为按实例求和；`game-rules.md` 拼进**所有**档（三档旗标态
   *   都含基座）⇒ **14 条全部重钉**。语义由本文件下方的 marker/文案用例与
   *   `card-face-table.test.ts` / `fields-lint.test.ts` / `threat.test.ts` /
   *   `mesh-skeleton.test.ts` 的 Σ 段口径用例机检；`--decision-discipline` 的 8 条片段
   *   sha 未变（片段文件本轮零改动）。
   *
   * 复核命令（14 条基线逐条可复核；与 PIPELINE-LIMITS-DISPOSITION §2.6/§3.3 同源）：
   *   ① off 三条 + on 三条 + 逐条款 / bundle：
   *      pnpm exec gnx output/decision-discipline-markers-ab-20260917/tools/prompt-shas.ts
   *      ⚠️ 2026-09-19 复核：该脚本已不在工作树（output/ 是实验产物目录，不随代码归档）
   *      ⇒ 用下面的 ③ 取代 ①②（同一条命令覆盖全部 14 条 + 决策纪律 8 条）。
   *   ② v2 四条 + patch 四条（gnx -e 只接受**单行**代码；输出与本文件常量逐字对比）：
   *      pnpm exec gnx -e 'const c=require("node:crypto");const s=(x)=>c.createHash("sha256").update(x,"utf-8").digest("hex").slice(0,16);const P={maxTurns:6,moduleBudget:12,perTurnModules:4,maxPatchOps:8};import("./src/runtime/plan-oneshot/cli/plan-prompts.ts").then((p)=>{for(const [k,v] of [["V2.author",p.authorSystemPrompt("on","on","v2")],["V2.authorHarness",p.buildAuthorSystemPrompt(true,P,"on","on","v2")],["V2.authorCandidates",p.buildCandidatesSystemPrompt(3,"on","on","v2")],["V2.authorCompressionOff",p.authorSystemPrompt("off","on","v2")],["PATCH.oracleHarness",p.buildReflectSystemPrompt(true,P,true,"oracle","on","on")],["PATCH.engineOnlyHarness",p.buildReflectSystemPrompt(true,P,true,"engine-only","on","on")],["PATCH.oracleHarnessCompressionOff",p.buildReflectSystemPrompt(true,P,true,"oracle","off","off")],["PATCH.engineOnlyHarnessCompressionOff",p.buildReflectSystemPrompt(true,P,true,"engine-only","off","off")]])console.log(k.padEnd(40),s(v))})'
   *   ③ 权威复核命令（2026-09-19 起）：一次打印 **14 条 prompt 基线 + 8 条决策纪律片段**，
   *      输出与本文件常量逐字对比（gnx -e 只接受**单行**代码）：
   *      pnpm exec gnx -e 'const c=require("node:crypto");const s=(x)=>c.createHash("sha256").update(x,"utf-8").digest("hex").slice(0,16);const P={maxTurns:6,moduleBudget:12,perTurnModules:4,maxPatchOps:8};import("./src/runtime/plan-oneshot/cli/plan-prompts.ts").then((p)=>{const rows=[["OFF.author",p.authorSystemPrompt("off","off")],["OFF.reflectOracle",p.reflectSystemPrompt("oracle","off","off")],["OFF.reflectEngineOnly",p.reflectSystemPrompt("engine-only","off","off")],["ON.author",p.authorSystemPrompt("on","on")],["ON.reflectOracle",p.reflectSystemPrompt("oracle","on","on")],["ON.reflectEngineOnly",p.reflectSystemPrompt("engine-only","on","on")],["V2.author",p.authorSystemPrompt("on","on","v2")],["V2.authorHarness",p.buildAuthorSystemPrompt(true,P,"on","on","v2")],["V2.authorCandidates",p.buildCandidatesSystemPrompt(3,"on","on","v2")],["V2.authorCompressionOff",p.authorSystemPrompt("off","on","v2")],["PATCH.oracleHarness",p.buildReflectSystemPrompt(true,P,true,"oracle","on","on")],["PATCH.engineOnlyHarness",p.buildReflectSystemPrompt(true,P,true,"engine-only","on","on")],["PATCH.oracleHarnessCompressionOff",p.buildReflectSystemPrompt(true,P,true,"oracle","off","off")],["PATCH.engineOnlyHarnessCompressionOff",p.buildReflectSystemPrompt(true,P,true,"engine-only","off","off")],["DD.endchk",p.composeDecisionDiscipline(["endchk"])],["DD.idem",p.composeDecisionDiscipline(["idem"])],["DD.candsem",p.composeDecisionDiscipline(["candsem"])],["DD.econ",p.composeDecisionDiscipline(["econ"])],["DD.layers",p.composeDecisionDiscipline(["layers"])],["DD.phases",p.composeDecisionDiscipline(["phases"])],["DD.on",p.composeDecisionDiscipline(p.parseDecisionClauses("on"))],["DD.all",p.composeDecisionDiscipline([...p.DECISION_CLAUSE_ORDER])]];for(const [k,v] of rows)console.log(k.padEnd(38),s(v))})'
   *   ⚠️ vitest 只在**每个用例的第一条**断言处报 received（不是全部 14 条），故重钉请用上面命令。
   */
  // 2026-10-09 重钉（L1-9 骰预算批）：author 973bf6c14e103780 → c9257bab6514ff38 /
  //   reflectOracle cf04073d14c0eaaa → 5f90d3f72d9431c9 / reflectEngineOnly cde301256536d907 → 097d0993b50fcd74
  //   （唯一断点 = 基座 plan-schema-spec.md 新增 `budget` 段 schema；三档旗标态都拼基座）
  // L1-4-2（2026-10-09 结果指标 claim 批）：reflect 两值再动（模板级文案）；OFF.author 不变。
  const OFF_BASELINE = {
    // 2026-09-19 重钉（第五次）：de5aa558484a7488 → 4619d6e05d5c8f95（基座 schema 新增
    // Cost assertions 行；本档不拼 rule-economy / sequence-fields，故只随基座动）
        // 2026-09-18 重钉（第六次）：4619d6e05d5c8f95 → ee07b9f77a3a173c（只随基座 threat 行动）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：ee07b9f77a3a173c → 4be033512d508ca7（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
    // 2026-09-21 重钉（fast/slow 标记修复批 prompt 口径债；非序号批次——本文件另有同名的
    // 2026-09-19「第八次」重钉，属 decision-discipline 的独立 describe，勿混）：
    //   4be033512d508ca7 → 49624e7363a30412。改动 = ① 基座 `prompts/game-rules.md`
    //   （fast/slow 定义改为「按卡行标记判据」：设备/料理/支援/多数事件在引擎里是
    //   `shouldFast=true`，旧行「打出料理/装备/支援牌是慢行动」与引擎矛盾；Play-a-card
    //   表行同步改指卡行标记）② `prompts/sequence-fields.md`（慢动作反例去掉
    //   "playing food / equipment / a support card"、示例 reason 与「同窗口」措辞对齐）。
    //   基座三档都拼 ⇒ **14 条再次全部重钉**；`field-reference.md`（harness 的
    //   field_reference 模块注入）同批改正但**不进**这 14 条 sha。零字段/零门控变化
    //   （纯文案澄清），由本文件下方的文案用例与 deck-detail.test.ts 的标记钉子机检。
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：2341408f2005d9f4 → 5b908345088f5553（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：5b908345088f5553 → e37fcc409bc59fd0（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：e37fcc409bc59fd0 → 8262c569d78d9fc3（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：8262c569d78d9fc3 → e19c37964192cb08（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-05 重钉（L1-3/L1-5 K1b「声明式价值表 + 加权 tie-break」）：e19c37964192cb08 → 973bf6c14e103780（基座 plan-schema-spec.md 的 `then` 内联 schema 补 `scoreWeights` 键 + 新增 `scoreWeights` / `values` 两条 bullet ⇒ 三档旗标态都拼基座）
// 2026-10-09 重钉（L1-10 整局计数批）：**off 臂三值零变化**——断点只在序列 on 通道 sequence-fields.md，本档 = (compression off, sequence off) ⇒ 与 2026-10-05 逐字节相同
// 2026-10-09 重钉（L1-6 调和可达性字段批）：**off 臂三值再次零变化**——唯一断点仍是序列 on 通道
//   `sequence-fields.md`（新增「Tuning reachability」字段组：`self.canAfford.<skill defId>.withinTunings.<K>`
//   / `dice.canReach.<element>Omni.withinTunings.<K>` + 写作纪律一句 + 一条段闸范例），
//   `field-reference.md`（harness 按需模块）同批新增同名字段手册但**不进**这 14 条 sha。
//   ⇒ 本档 = (compression off, sequence off) ⇒ 与 2026-10-09 的 L1-10 批逐字节相同（不变证据）。
author: "e3c124221e62db77",
    // 68d6c31f3fd0c5d8 → 14326a43cb41a067（同上，只随基座动）
        // 2026-09-18 重钉（第六次）：14326a43cb41a067 → 489eb1618254c700（同上，只随基座动）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：489eb1618254c700 → 1f7a62490010e409（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：f4a014c141afe4f6 → e2398fac3ed6a2c0（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：e2398fac3ed6a2c0 → ccf646836ea753ee（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：ccf646836ea753ee → ff1a5a718adedeac（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：ff1a5a718adedeac → eb98276f54e7bda4（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-05 重钉（L1-3/L1-5 K1b「声明式价值表 + 加权 tie-break」）：eb98276f54e7bda4 → cf04073d14c0eaaa（基座 plan-schema-spec.md 的 `then` 内联 schema 补 `scoreWeights` 键 + 新增 `scoreWeights` / `values` 两条 bullet ⇒ 三档旗标态都拼基座）
// 2026-10-11 重钉（**本批 = 修复批②：顶层段 patch op + claim 纪律统一**，详注见文件头）：
//   683fee477269d3dc → 6a3a28632f2de5d5（唯一断点 = 两个 reflect 模板的 claim 纪律句；
//   基座 / author 模板 / 两条 on 通道片段零改动 ⇒ 本档的 author 值不动，作不变证据）
// 2026-12-02 重钉（止血零命中误删 + revise 清空 sets/setsTurn 批）：reflectOracle 4a24699024f2f266 → b8e975e501987303 /
//   reflectEngineOnly 117abbd6893c5e52 → 9dc8014cb9d51f22（reflect-system*.md zero-hit 豁免文案；author 未动）
reflectOracle: "b8e975e501987303",
    // ddb85df836123c2e → 508a924d112f46d4（同上，只随基座动）
        // 2026-09-18 重钉（第六次）：508a924d112f46d4 → b95734d39a31d646（同上，只随基座动）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：b95734d39a31d646 → d329ce625ed6c99f（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：448512bbe6c1bfef → ef1e06b5de35bbc0（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：ef1e06b5de35bbc0 → f5e8d480eee41d1b（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：f5e8d480eee41d1b → aab25d4840e4e2b4（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：aab25d4840e4e2b4 → 6c38c95eff3190fa（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-05 重钉（L1-3/L1-5 K1b「声明式价值表 + 加权 tie-break」）：6c38c95eff3190fa → cde301256536d907（基座 plan-schema-spec.md 的 `then` 内联 schema 补 `scoreWeights` 键 + 新增 `scoreWeights` / `values` 两条 bullet ⇒ 三档旗标态都拼基座）
// 2026-10-11 重钉（本批 = 修复批②）：23a8f7d966e9e145 → 19259d28410c568d（同上一行，engine-only 模板的 claim 纪律句与 mandatory 条同步改写）
reflectEngineOnly: "9dc8014cb9d51f22",
  } as const

  it("两个 reflect 变体同步区分官方历史读数与修订后预测", () => {
    for (const prompt of [REFLECT_SYSTEM_PROMPT, REFLECT_SYSTEM_PROMPT_ENGINE_ONLY]) {
      expect(prompt).toContain("official combined win rate")
      expect(prompt).toContain("revisedPredictions` are forecasts after your revision, not historical observations")
      expect(prompt).toContain("every rule in all three zero-hit warnings")
      expect(prompt).toContain("turn-cap-patch-salvage")
    }
  })

  it("on 态（默认）四个注入点齐备：Rule economy / Discipline 去重三条 / Repetition 说明段 / patch 去重节", () => {
    expect(authorSystemPrompt("on")).toBe(AUTHOR_SYSTEM_PROMPT)
    expect(reflectSystemPrompt("oracle", "on")).toBe(REFLECT_SYSTEM_PROMPT)
    expect(reflectSystemPrompt("engine-only", "on")).toBe(REFLECT_SYSTEM_PROMPT_ENGINE_ONLY)
    // author 侧：Rule economy 节（含可利用性闸交叉引用）
    expect(AUTHOR_SYSTEM_PROMPT).toContain("# Rule economy (hard requirements)")
    expect(AUTHOR_SYSTEM_PROMPT).toContain("Removing an availability gate is required")
    // reflect 侧：Discipline 去重三条 + Repetition 说明段（两变体）
    for (const p of [REFLECT_SYSTEM_PROMPT, REFLECT_SYSTEM_PROMPT_ENGINE_ONLY, buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on")]) {
      expect(p).toContain("Deduplication is a first-class revision goal")
      expect(p).toContain("Do not over-merge")
      expect(p).toContain("Reason budget")
      expect(p).toContain("If the input contains the `# Repetition stats` section")
      expect(p).toContain("authoritative for structure")
    }
    // patch 协议侧：Deduplication with ops 节
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on")).toContain("# Deduplication with ops")
  })

  it("off 态不含任何压缩文案（author / reflect 两变体 / patch / candidates 全路径）", () => {
    const offs = [
      authorSystemPrompt("off"),
      buildCandidatesSystemPrompt(3, "off"),
      reflectSystemPrompt("oracle", "off"),
      reflectSystemPrompt("engine-only", "off"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "off"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "off"),
      buildReflectSystemPrompt(false, undefined, false, "engine-only", "off"),
    ]
    for (const p of offs) {
      for (const m of COMPRESSION_MARKERS) expect(p).not.toContain(m)
      // 占位符与片段标记不得残留
      expect(p).not.toMatch(/@@[A-Z_]+@@/)
      expect(p).not.toMatch(/\{\{[A-Z_]+\}\}/)
    }
  })

  it("off 态 sha256 基线钉住（2026-09-18 起「= 压缩改造前形态」恒等式失效，见 OFF_BASELINE 注释）", () => {
    // ⚠️ 2026-09-14 序列设施 A/B 引入第二自变量 `--sequence-fields`（默认 on）后，
    // "压缩改造前形态" = **压缩与序列设施双 off**。双 off 的装配路径把两个新片段
    // （sequence-fields / sequence-advice）的占位行连同行尾删除，因此这里的
    // sha16(...("off", "off")) 曾与 OFF_BASELINE 常量逐字节相同——那是"序列设施 off
    // 态 == 改动前"的机械证据（片段确实被完全隔离）。
    // 2026-09-18 起该"= 改动前"语义作废（基座 plan-schema-spec.md:6 的 turn 作用域措辞改正，
    // 见 OFF_BASELINE 注释）；片段隔离本身仍由下面两条 parity 用例机械证明。
    // 单 off（compression off, sequence on）是新的压缩控制臂口径，sha 已随新片段改变。
    expect(sha16(authorSystemPrompt("off", "off"))).toBe(OFF_BASELINE.author)
    expect(sha16(reflectSystemPrompt("oracle", "off", "off"))).toBe(OFF_BASELINE.reflectOracle)
    expect(sha16(reflectSystemPrompt("engine-only", "off", "off"))).toBe(OFF_BASELINE.reflectEngineOnly)
  })

  it("off 态 == on 态精确删去四个片段（分隔空行一并回收，无残留/无多余空行）", () => {
    // 片段文件独立读入（与装配实现同源但独立于其代码路径），逐字节核对 on − 片段 == off。
    // 序列设施片段在两侧取相同态（这里取 "off"）以隔离压缩这一自变量：
    // 即 (compressionOn, seqOff) − 压缩片段 == (compressionOff, seqOff)。
    const fragment = (name: string) => readFileSync(fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url)), "utf-8").replace(/\r\n/g, "\n").replace(/\n$/, "") // 行尾归一：与 plan-prompts.ts 的 loadPrompt 同口径（工作树里部分片段文件是 CRLF）
    const ruleEconomy = fragment("rule-economy")
    const discipline = fragment("compression-discipline")
    const evidence = fragment("compression-evidence")
    const patchOps = fragment("compression-patch-ops")
    /** 独立成段的片段：on 态里以 `\n` + 片段 + `\n` 插入；列表续写（discipline）无前置空行 */
    const cutSection = (s: string, frag: string) => s.split(`\n${frag}\n`).join("")
    const cutList = (s: string, frag: string) => s.split(`${frag}\n`).join("")

    expect(cutSection(authorSystemPrompt("on", "off"), ruleEconomy)).toBe(authorSystemPrompt("off", "off"))
    expect(cutList(cutSection(reflectSystemPrompt("oracle", "on", "off"), evidence), discipline)).toBe(reflectSystemPrompt("oracle", "off", "off"))
    expect(cutList(cutSection(reflectSystemPrompt("engine-only", "on", "off"), evidence), discipline)).toBe(reflectSystemPrompt("engine-only", "off", "off"))
    const patchOn = buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "off")
    const patchCut = cutSection(cutList(cutSection(patchOn, evidence), discipline), patchOps)
    expect(patchCut).toBe(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "off", "off"))
  })

  it("parseCompressionPromptMode：缺省 = on；显式 on/off 接受；非法值抛错（不静默兜底）", () => {
    expect(parseCompressionPromptMode(undefined)).toBe("on")
    expect(parseCompressionPromptMode("on")).toBe("on")
    expect(parseCompressionPromptMode("off")).toBe("off")
    expect(() => parseCompressionPromptMode("false")).toThrow()
    expect(() => parseCompressionPromptMode("")).toThrow()
  })
})

describe("序列设施 A/B 开关（--sequence-fields on|off；F5/F6）", () => {
  const sha16 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16)
  const fragment = (name: string) => readFileSync(fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url)), "utf-8").replace(/\r\n/g, "\n").replace(/\n$/, "") // 行尾归一：与 plan-prompts.ts 的 loadPrompt 同口径（工作树里部分片段文件是 CRLF）
  const legacyFragment = (name: string) => fragment(name).replace(/<!-- v3-telemetry:start -->\n[\s\S]*?<!-- v3-telemetry:end -->\n/g, "")
  /** 序列设施两组文案的独有锚点（off 态必须全部缺席） */
  const SEQUENCE_MARKERS = [
    "# Sequence facilities (plan flags, within-turn action history, whole-game counters, board entity fields, anyOf)",
    "plan.turnFlag.<name>",
    "self.skillUsedThisTurn.<type>",
    // L1-10（F6）整局计数三字段：进 on 通道（sequence-fields.md）⇒ 词表随本档注入
    "self.cardPlayedThisGame.<card defId>",
    "self.tuningsThisGame",
    "opp.cardPlayedThisGame.<card defId>",
    "self.active.hasStatus.",
    "self.active.equipped.<tag>",
    // 2026-10-09（L1-6）调和可达性字段组：进 on 通道（sequence-fields.md）⇒ 词表随本档注入
    "self.canAfford.<skill defId>.withinTunings.<K>",
    "dice.canReach.<element>Omni.withinTunings.<K>",
    "One rule with `anyOf` replaces a per-element clone family",
    "**Multi-step setups**",
    "A payoff rule whose precondition you cannot observe is a dead rule.",
  ] as const
  /**
   * on 态（压缩 on + 序列设施 on）系统提示词的 sha256 前 16 hex——序列设施新增文案
   * 改变了 on 态字节，故按 plan-prompts.test.ts 的既有规矩重钉。
   * 2026-09-18 重钉（第四次）：本轮**两个自变量都动**——
   * ① 基座 `plan-schema-spec.md:6` 的 turn 作用域措辞（4 组 14 条 sha 全动）；
   * ② `sequence-fields.md` 的 round-scope/this round → turn-scope（只动 on 态，即本条三值）。
   * off 态三个 sha 随 ① 变化：**不再**"逐字节等于改动前"，语义变化说明见 OFF_BASELINE 注释。
   * 2026-09-19 重钉（第五次 =「费用修正传递链路」批次）：本档三值**同时**随 ① 基座
   * `plan-schema-spec.md` 新增的 Cost assertions 行 与 ② `rule-economy.md` 的费用/滤牌
   * 口径改写 而变（本档 = 压缩 on + 序列 on；序列片段本轮也动，但那是 sequence-fields.md）。
   * 2026-09-18 重钉（第六次 = 收尾波 3b）：本档三值随 ① 基座 `plan-schema-spec.md:16`
   * 的 `opp.threat` 两处最小改 与 ② `sequence-fields.md` 新增三个 SEQUENCE 形态
   * （`combatStatus.has` / `.var.<name>` / `.nightsoul`）而全部再动（本档 = 压缩 on +
   * 序列 on，两者都拼）。
   *
   * 复核命令见 OFF_BASELINE 注释末尾「复核命令」段 ③。
   */
  // 2026-10-09 重钉（L1-9 骰预算批）：author eba4f18eb0ade4f4 → 422a5fc2285d4ac2 /
  //   reflectOracle d794bbcfab60c530 → e515d179141381f4 / reflectEngineOnly 690d45f289ffea5c → ffe4ad38fa21cd02
  //   （断点 = 基座 budget 段 + 序列 on 通道 `self.diceSpentThisTurn` 词条）
  // L1-4-2（2026-10-09）：reflect 两值再动（模板级文案）；ON.author / V2 四值不变。
  const ON_BASELINE = {
    // 2026-09-15 重钉（第三轮提示词迭代：sequence-fields.md 增「旗标读侧必须合取（附
    // 读侧稀释反例）/ payoff 优先级前置 / payoff 选恒可用动作」三条；off 态当时不变）
    // 2026-09-15 重钉（第六轮 item ①：reflect 两变体 ruleRef 格式说明处加一句链级注释
    // 目标 CHAIN_RULE_REF_ADVICE，载体 = plan-prompts.ts 代码常量、门控 = --sequence-fields；
    // author 变体无该锚点行 → author sha 当时不变；off 态三个 sha 当时亦不变）
    // 2026-09-19 重钉（第五次）：三值全部再动（基座 Cost assertions 行 + rule-economy.md
    // 费用/滤牌口径 + sequence-fields.md 三个手牌附着字段）
    // e980ea87d0b318ac → 0479fd0c14d38d40
        // 2026-09-18 重钉（第六次）：0479fd0c14d38d40 → 760a4e6d804ed9f6（基座 threat 行 + sequence-fields 三新字段）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：760a4e6d804ed9f6 → ff38c5f31da3485a（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：ce3f6786182869b9 → 69aafc1ec159de76（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：69aafc1ec159de76 → 37bacd64978b4e90（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：37bacd64978b4e90 → 03e191ffae6a063b（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：03e191ffae6a063b → 9266379efcbed23a（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-05 重钉（L1-3/L1-5 K1b「声明式价值表 + 加权 tie-break」）：9266379efcbed23a → ea0b29302a684220（基座 plan-schema-spec.md 的 `then` 内联 schema 补 `scoreWeights` 键 + 新增 `scoreWeights` / `values` 两条 bullet ⇒ 三档旗标态都拼基座）
// 2026-10-09 重钉（L1-10 整局计数批）：ea0b29302a684220 → 6faaa41fa825b627（序列 on 通道 sequence-fields.md 新增整局计数三字段 + 标题/写作纪律各一处）
// 2026-10-09 重钉（L1-6 调和可达性字段批）：6faaa41fa825b627 → eba4f18eb0ade4f4 /
//   82624b68fa497cfa → d794bbcfab60c530 / be806a66eb0236a3 → 690d45f289ffea5c（唯一断点 =
//   序列 on 通道 `sequence-fields.md` 的调和可达性字段组；三值都拼该片段）
author: "6c459c6eb30c33fb",
    // ce5eb5b8d709b71e → f6c905ea471a14be
        // 2026-09-18 重钉（第六次）：f6c905ea471a14be → 7205e1e5662706f2（基座 threat 行 + legend）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：7205e1e5662706f2 → 20031a9f077fbb6e（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：eca318765204ff7e → 84c4218d4effd651（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：84c4218d4effd651 → bdd57752cef60d8d（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：bdd57752cef60d8d → ae69e2c28f12a1a3（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：ae69e2c28f12a1a3 → 98344b0ca87088d3（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-09 重钉（L1-10 整局计数批）：5a8661e282ffd9b6 → 82624b68fa497cfa（reflect 提示词同拼序列 on 通道）
// 2026-10-11 重钉（本批 = 修复批②：顶层段 op + claim 纪律统一）：1f92d3e77b585834 → 6ce64474e3579bb7（reflect 模板级文案；on 通道与基座未动）
// 2026-12-02 重钉（止血零命中误删 + revise 清空 sets/setsTurn 批）：reflectOracle 969e1f6ab9ddd754 → 2e8962f63f2fb2da /
//   reflectEngineOnly d9f2fa9d651d9e3d → dfd8437f6a1db256
reflectOracle: "2e8962f63f2fb2da",
    // f9f6e3eb798914bb → cce55812c8e7166b
        // 2026-09-18 重钉（第六次）：cce55812c8e7166b → d04f6177d6c3c92e（基座 threat 行 + legend）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：d04f6177d6c3c92e → da20c4960d61e23d（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：9eb783de10b3f8bb → a60f973e8396563a（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：a60f973e8396563a → 02bd461b863ab40e（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：02bd461b863ab40e → 91af9f0951c6dae4（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：91af9f0951c6dae4 → 353f64e78fbaaf0f（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-09 重钉（L1-10 整局计数批）：fb86ab27abcba464 → be806a66eb0236a3（同上）
// 2026-10-11 重钉（本批）：97d3ac2abf0dacc7 → 6405a3d300956144（reflect engine-only 模板级文案）
reflectEngineOnly: "dfd8437f6a1db256",
  } as const

  it("on 态：三变体都含序列设施章节与写作纪律（schema 末尾 + Planning advice 续写）", () => {
    for (const p of [authorSystemPrompt("on", "on"), reflectSystemPrompt("oracle", "on", "on"), reflectSystemPrompt("engine-only", "on", "on")]) {
      expect(p).toContain("# Sequence facilities (plan flags, within-turn action history, whole-game counters, board entity fields, anyOf)")
      expect(p).toContain("plan.turnFlag.<name>")
      expect(p).toContain("plan.flag.<name>")
      expect(p).toContain("self.lastActionCase")
      expect(p).toContain("self.cardPlayedThisTurn.<card defId>")
      // L1-10（F6）：整局计数三字段在 on 通道可见（off 臂由 SEQUENCE_MARKERS 钉缺席）
      expect(p).toContain("self.cardPlayedThisGame.<card defId>")
      expect(p).toContain("self.tuningsThisGame")
      expect(p).toContain("opp.cardPlayedThisGame.<card defId>")
      // 2026-10-09（L1-6）：调和可达性字段组在 on 通道可见（off 臂由 SEQUENCE_MARKERS 钉缺席）
      expect(p).toContain("self.canAfford.<skill defId>.withinTunings.<K>")
      expect(p).toContain("dice.canReach.<element>Omni.withinTunings.<K>")
      expect(p).toContain("self.active.shield")
      expect(p).toContain('anyOf')
    }
    // 写作纪律一条只在 author 的 Planning advice 内（reflect 变体不带该 bullet）
    expect(authorSystemPrompt("on", "on")).toContain("**Multi-step setups**")
    expect(reflectSystemPrompt("oracle", "on", "on")).not.toContain("**Multi-step setups**")
    // anyOf 指引落在 schema 章节内（clone family 反例）
    expect(authorSystemPrompt("on", "on")).toContain("One rule with `anyOf` replaces a per-element clone family")
    // 两条纪律都在（序列设施章节 + Planning advice bullet）
    expect(authorSystemPrompt("on", "on")).toContain("do NOT rely on round numbers alone for sequencing")
  })

  it("off 态：两条片段全部不拼、占位符不残留（author / reflect 两变体 / patch / candidates / harness 全路径）", () => {
    const offs = [
      authorSystemPrompt("on", "off"),
      authorSystemPrompt("off", "off"),
      buildCandidatesSystemPrompt(3, "on", "off"),
      reflectSystemPrompt("oracle", "on", "off"),
      reflectSystemPrompt("engine-only", "on", "off"),
      buildReflectSystemPrompt(true, PROTOCOL, false, "engine-only", "on", "off"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "off"),
      buildReflectSystemPrompt(false, undefined, false, "engine-only", "on", "off"),
      buildAuthorSystemPrompt(true, PROTOCOL, "on", "off"),
    ]
    for (const p of offs) {
      for (const m of SEQUENCE_MARKERS) expect(p).not.toContain(m)
      expect(p).not.toContain("@@SEQUENCE_FIELDS@@")
      expect(p).not.toContain("@@SEQUENCE_ADVICE@@")
      expect(p).not.toMatch(/@@[A-Z_]+@@/)
      expect(p).not.toMatch(/\{\{[A-Z_]+\}\}/)
    }
  })

  it("on 态 sha 基线（重钉；见 ON_BASELINE 注释）", () => {
    expect(sha16(authorSystemPrompt("on", "on"))).toBe(ON_BASELINE.author)
    expect(sha16(reflectSystemPrompt("oracle", "on", "on"))).toBe(ON_BASELINE.reflectOracle)
    expect(sha16(reflectSystemPrompt("engine-only", "on", "on"))).toBe(ON_BASELINE.reflectEngineOnly)
  })

  it("parity：on − 序列设施片段 == off（两组片段逐字节回收，压缩态取相同值）", () => {
    const seqFields = legacyFragment("sequence-fields")
    const seqAdvice = fragment("sequence-advice")
    // schema 末尾是 CRLF 文件里以 LF 结尾的占位行：on 态形态 = `\n<片段>\n`
    const cutSection = (s: string, frag: string) => s.split(`\n${frag}\n`).join("")
    // Planning advice 是列表续写：无前置空行
    const cutList = (s: string, frag: string) => s.split(`${frag}\n`).join("")
    // 链级 ruleRef 说明句同属序列设施门控（第六轮 item ①）：载体是代码常量、位置在
    // ruleRef 闭集行之后，故 parity 需额外回收该行（on 态 = `\n- <句>`）
    const cutAdvice = (s: string) => s.split(`\n- ${CHAIN_RULE_REF_ADVICE}`).join("")

    expect(cutList(cutSection(authorSystemPrompt("on", "on"), seqFields), seqAdvice)).toBe(authorSystemPrompt("on", "off"))
    expect(cutAdvice(cutSection(reflectSystemPrompt("oracle", "on", "on"), seqFields))).toBe(reflectSystemPrompt("oracle", "on", "off"))
    expect(cutAdvice(cutSection(reflectSystemPrompt("engine-only", "on", "on"), seqFields))).toBe(reflectSystemPrompt("engine-only", "on", "off"))
    const patchOn = buildReflectSystemPrompt(true, PROTOCOL, false, "oracle", "on", "on")
    expect(cutAdvice(cutSection(patchOn, seqFields))).toBe(buildReflectSystemPrompt(true, PROTOCOL, false, "oracle", "on", "off"))
  })

  it("链级 ruleRef 说明句（第六轮 item ①）：reflect 两变体 on 态各一句、紧跟 ruleRef 闭集行、author 不受影响", () => {
    const CLOSED_SET_LINE = '- Every ruleVerdicts `ruleRef` must reference a rule that actually exists in the input plan (`"global:<priority>"` / `"phase:<phaseId>:<priority>"` / `"opening:0"`).'
    // 文案自检：纯英文、不含 oracle 字样（engine-only 变体的硬约束）
    expect(CHAIN_RULE_REF_ADVICE).not.toMatch(/[\u4e00-\u9fff]/)
    expect(CHAIN_RULE_REF_ADVICE).not.toMatch(/oracle/i)
    for (const p of [
      reflectSystemPrompt("oracle", "on", "on"),
      reflectSystemPrompt("engine-only", "on", "on"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on"),
    ]) {
      // 恰好一句（装配不重复插入）
      expect(p.split(CHAIN_RULE_REF_ADVICE).length - 1).toBe(1)
      // 位置：紧随 ruleRef 闭集说明行（`- ` 续写，同一 bullet 列表内）
      expect(p).toContain(`${CLOSED_SET_LINE}\n- ${CHAIN_RULE_REF_ADVICE}\n`)
      // 文案指向首轮注入段的实际标题
      expect(p).toContain("# Flag chains")
    }
    // author 变体无该行 → CHAIN_RULE_REF_ADVICE 不改变 author 臂
    expect(authorSystemPrompt("on", "on")).not.toContain(CHAIN_RULE_REF_ADVICE)
    // off 态（序列设施控制臂）不拼该句；与其对应的"双 off == 改动前"恒等式已于
    // 2026-09-18 作废（基座措辞变更），现由 OFF_BASELINE 常量直接钉住
    for (const p of [
      reflectSystemPrompt("oracle", "on", "off"),
      reflectSystemPrompt("engine-only", "on", "off"),
      reflectSystemPrompt("oracle", "off", "off"),
      reflectSystemPrompt("engine-only", "off", "off"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "off"),
    ]) {
      expect(p).not.toContain(CHAIN_RULE_REF_ADVICE)
    }
  })

  it("planSchemaSpec：off 态等于模板删去占位行（与改动前的 schema 文本逐字节一致）", () => {
    const off = planSchemaSpec("off")
    // 2026-09-29 行尾归一化批：loadPrompt 读入即 \r\n → \n，模板末尾固定为 LF。
    expect(off.endsWith("rotate in.\n")).toBe(true)
    expect(off).not.toContain("@@SEQUENCE_FIELDS@@")
    expect(planSchemaSpec("on")).toBe(`${off}\n${legacyFragment("sequence-fields")}\n`)
    // 公开常量 = on 态
    expect(PLAN_SCHEMA_SPEC).toBe(planSchemaSpec("on"))
    // schema 里含 `` $` `` 的那一行仍在（$ 特殊模式回归护栏；按内容定位，不写死行号）
    expect(PLAN_SCHEMA_SPEC.split("\n").some((l) => l.includes("$`"))).toBe(true)
  })

  it("parseSequenceFieldsMode：缺省 = on；显式 on/off 接受；非法值抛错（不静默兜底）", () => {
    expect(parseSequenceFieldsMode(undefined)).toBe("on")
    expect(parseSequenceFieldsMode("on")).toBe("on")
    expect(parseSequenceFieldsMode("off")).toBe("off")
    expect(() => parseSequenceFieldsMode("false")).toThrow()
    expect(() => parseSequenceFieldsMode("")).toThrow()
  })

  it("2B / Tier 0 / composite ops 只在 telemetryPrompt opt-in 时出现，旧臂不残留占位符", () => {
    const legacy = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true)
    expect(legacy).not.toContain("@@TELEMETRY_PATCH_OPS@@")
    expect(legacy).not.toContain("hand.countCard.<defId>")
    expect(legacy).not.toContain("Tier 0 global reflex rules")
    expect(legacy).not.toContain("`split_rule`")
    const enabled = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true, false, true)
    expect(enabled).toContain("hand.countCard.<defId>")
    expect(enabled).toContain("self.active.status.<defId>.var.<name>")
    expect(enabled).toContain("Tier 0 global reflex rules")
    expect(enabled).toContain("Tier 0 `reflexRules` → intent script / active-intent local rules → phase rules / global default rules → fallback")
    expect(enabled).toContain("`split_rule`")
    expect(enabled).toContain("`demote_to_intent`")
    expect(enabled).toContain("one logical op")
    expect(enabled).not.toContain("@@TELEMETRY_PATCH_OPS@@")
    expect(enabled).not.toContain("<!-- v3-telemetry:")
    const legacyAuthor = authorSystemPrompt("on", "on", "v2")
    const neutralAuthor = authorSystemPrompt("on", "on", "v2", [], "off", false, true)
    expect(legacyAuthor).toContain("full-energy burst")
    expect(neutralAuthor).not.toContain("> full-energy burst >")
    expect(neutralAuthor).not.toContain("ramp this character's energy toward its burst")
    expect(neutralAuthor).toContain("the deck's own win-condition and resource-conversion lines")
    expect(neutralAuthor).toContain("convert this deck's prepared resources or board position")
  })

  it("两旗标正交：authorSystemPromptFor 把 sequenceFields 透传到各路径", () => {
    const base = { candidates: undefined, turns: 1, moduleBudget: 12, perTurnModules: 4 } as const
    expect(authorSystemPromptFor({ ...base, compressionPrompt: "on", sequenceFields: "off" }))
      .toBe(authorSystemPrompt("on", "off"))
    expect(authorSystemPromptFor({ ...base, compressionPrompt: "off", sequenceFields: "on" }))
      .toBe(authorSystemPrompt("off", "on"))
    expect(authorSystemPromptFor({ ...base, candidates: 3, compressionPrompt: "on", sequenceFields: "off" }))
      .toBe(buildCandidatesSystemPrompt(3, "on", "off"))
    const proto = { maxTurns: 6, moduleBudget: 12, perTurnModules: 4 }
    expect(authorSystemPromptFor({ ...base, turns: 6, compressionPrompt: "on", sequenceFields: "off" }))
      .toBe(buildAuthorSystemPrompt(true, proto, "on", "off"))
  })
})

describe("author 侧 prompt 旁档（SYSTEM+USER 全文，2026-09-13）", () => {
  const USER = "# Your deck (share code AAA)\n\n## Characters\n- 重云\n\nWrite a GamePlanV1."
  const baseArgs = { candidates: undefined, turns: 1, moduleBudget: 12, perTurnModules: 4, compressionPrompt: "on" } as const

  it("formatPromptSidecar：与 reflect 的落盘格式逐字同构（# SYSTEM / # USER（首轮））", () => {
    const text = formatPromptSidecar("SYS", "USR")
    expect(text).toBe("# SYSTEM\n\nSYS\n\n# USER（首轮）\n\nUSR\n")
    // 段序：SYSTEM 全文在前、USER 在后，各段之间恰一空行，结尾一个换行
    expect(text.split("\n").slice(0, 4)).toEqual(["# SYSTEM", "", "SYS", ""])
    expect(text.slice(text.indexOf("# USER（首轮）"))).toBe("# USER（首轮）\n\nUSR\n")
  })

  it("authorSystemPromptFor 分派 = 各路径的实际构造（旁档与实发提示词同源）", () => {
    expect(authorSystemPromptFor(baseArgs)).toBe(authorSystemPrompt("on"))
    expect(authorSystemPromptFor({ ...baseArgs, compressionPrompt: "off" })).toBe(authorSystemPrompt("off"))
    expect(authorSystemPromptFor({ ...baseArgs, candidates: 3 })).toBe(buildCandidatesSystemPrompt(3, "on"))
    expect(authorSystemPromptFor({ ...baseArgs, candidates: 3, compressionPrompt: "off" }))
      .toBe(buildCandidatesSystemPrompt(3, "off"))
    const proto = { maxTurns: 6, moduleBudget: 12, perTurnModules: 4 }
    expect(authorSystemPromptFor({ ...baseArgs, turns: 6 }))
      .toBe(buildAuthorSystemPrompt(true, proto, "on"))
    expect(authorSystemPromptFor({ ...baseArgs, turns: 6, compressionPrompt: "off" }))
      .toBe(buildAuthorSystemPrompt(true, proto, "off"))
  })

  it("落盘全文可机检两态自变量（# Rule economy 只在 on 臂出现）", () => {
    const on = formatPromptSidecar(authorSystemPromptFor(baseArgs), USER)
    const off = formatPromptSidecar(authorSystemPromptFor({ ...baseArgs, compressionPrompt: "off" }), USER)
    // 两臂 user 段逐字节相同——系统段才是唯一自变量（与 compression-ab2 的 A/B 口径一致）
    expect(on.slice(on.indexOf("# USER（首轮）"))).toBe(off.slice(off.indexOf("# USER（首轮）")))
    expect(on).toContain("# SYSTEM")
    expect(on).toContain("# Rule economy (hard requirements)")
    expect(off).toContain("# SYSTEM")
    expect(off).not.toContain("# Rule economy")
    // 末段 = 首轮 user 原文（逐字节），后随一个换行
    expect(on.endsWith(`${USER}\n`)).toBe(true)
  })

  it("多轮路径（--candidates / --turns>1）的首轮旁档同样含系统提示词章节", () => {
    const cand = formatPromptSidecar(authorSystemPromptFor({ ...baseArgs, candidates: 2 }), USER)
    expect(cand).toContain("# SYSTEM")
    expect(cand).toContain("Candidate drafting mode")
    const agentic = formatPromptSidecar(authorSystemPromptFor({ ...baseArgs, turns: 4 }), USER)
    expect(agentic).toContain("# SYSTEM")
    // harness 协议章节已拼接（占位全部替换；与实发提示词的构造同源）
    expect(agentic).toContain("request_modules")
    expect(agentic).not.toMatch(/\{\{[A-Z_]+\}\}/)
  })

  it("author harness 只保留命令协议，并明确完整/分段模块和链尾 catch-all", () => {
    const agentic = buildAuthorSystemPrompt(true, { maxTurns: 4, moduleBudget: 12, perTurnModules: 4 })
    expect(agentic).toContain("Output exactly one JSON command per round")
    expect(agentic).toContain("do not output a bare plan")
    expect(agentic).not.toContain("# Output format (GamePlanV1")
    expect(agentic).toContain("delivered in full without truncation")
    expect(agentic).toContain("general_plan")
    expect(agentic).toContain("Legal catch-all form")
    expect(agentic).toContain("feature[].name")
    expect(agentic).toContain("object-key vocabulary")
  })
})

describe("起草形态 V2 开关（--strategy-form v1|v2；P2 §5.1）", () => {
  const sha16 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16)
  const fragment = (name: string) => readFileSync(fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url)), "utf-8").replace(/\r\n/g, "\n").replace(/\n$/, "") // 行尾归一：与 plan-prompts.ts 的 loadPrompt 同口径（工作树里部分片段文件是 CRLF）
  /** V2 两组文案的独有锚点（v1 臂必须全部缺席） */
  const V2_MARKERS = [
    "# GamePlanV2 intent layer",
    "# Intent mesh authoring (V2 form",
    "An intent is not a phase.",
    "Never write a tautological edge",
    "horizon` is a gate, not an action budget",
    "emit `exit`-kind intents",
    "evidence.source: \"author\"",
  ] as const
  /**
   * v2 态（压缩 on + 序列设施 on + 起草形态 v2）系统提示词的 sha256 前 16 hex。
   * 重钉历史：P2 §5.1 首次钉定（工具 `.tmp/seq-sha.mts`，该临时脚本已不在工作树 ⇒
   * 不可复核，2026-09-18 起改用 OFF_BASELINE 注释末尾「复核命令」段 ②）；
   * 2026-09-18 重钉（第四次）：基座 `plan-schema-spec.md:6` + `sequence-fields.md` 的
   * turn 作用域措辞变更（v2 腿两个片段都拼 ⇒ 四值全动）。
   * v2 与 v1 的**结构性**关系不变：v2 − mesh-authoring/mesh-v2-spec == v1（parity 用例机检）。
   * 2026-09-19 重钉（第五次 =「费用修正传递链路」批次）：四值再动（v2 腿既拼基座
   * `plan-schema-spec.md` 的新 Cost assertions 行，也拼本轮改动的 `sequence-fields.md`；
   * `authorCompressionOff` 为压缩 off + 序列 on ⇒ 只随基座 + sequence-fields 动）。
   * 2026-09-18 重钉（第六次 = 收尾波 3b）：四值再动（基座 `plan-schema-spec.md:16` 的
   * `opp.threat` 两处最小改 + `sequence-fields.md` 三个新 SEQUENCE 形态）。
   * 复核命令见 OFF_BASELINE 注释末尾「复核命令」段 ③。
   */
  // 2026-10-09 重钉（L1-9 骰预算批）：2921adc45571f581 → f3c117d354309c7c / f71e7617bc3ecaee → 9d18da171270171e /
  //   cd12a965fc57bac9 → f4a765a870a6af8a / fdb7f274ce6dbcdd → 1a878dab824e7e02（四值同断点）
  const V2_BASELINE = {
    // e3c737bdc3066a3c → 9663b833f43aaa61
        // 2026-09-18 重钉（第六次）：9663b833f43aaa61 → 5305d1161c974f0d（基座 threat 行 + sequence-fields 三新字段）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：5305d1161c974f0d → e2f80b50863ed261（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：bf32492c5ab3b073 → cf038bfcae37af9e（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：cf038bfcae37af9e → 1ac3f95c1a2ee6de（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：1ac3f95c1a2ee6de → f3a7dad36530c8d0（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：f3a7dad36530c8d0 → 1eb6e67cb6837bc6（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-05 重钉（L1-3/L1-5 K1b「声明式价值表 + 加权 tie-break」）：1eb6e67cb6837bc6 → cc03f756f495f908（基座 plan-schema-spec.md 的 `then` 内联 schema 补 `scoreWeights` 键 + 新增 `scoreWeights` / `values` 两条 bullet ⇒ 三档旗标态都拼基座）
// 2026-10-09 重钉（L1-10 整局计数批）：cc03f756f495f908 → 9d680d190737c834（唯一断点 = 序列 on 通道 sequence-fields.md 新增整局计数三字段；V2 四值都拼该片段）
// 2026-10-09 重钉（L1-6 调和可达性字段批）：9d680d190737c834 → 2921adc45571f581 /
//   1c5310bccab80fb7 → f71e7617bc3ecaee / a9538fe84bbb2251 → cd12a965fc57bac9 /
//   d92aa8002b5a81be → fdb7f274ce6dbcdd（同上：V2 四值都拼序列 on 通道）
// 2026-11-23 重钉（-07 V2 执行器与提示硬契约批）：四值同断点——`mesh-v2-spec.md` 新增
//   「rules 必填可空」「horizon.min 缺省=不闸」「version 是判别键（V1+intents 会被拒）」三段，
//   `mesh-authoring.md` 同步写作纪律；v1/reflect/patch 值零变化（本文件机检）。
//   旧 → 新：89b67f76d38332f2 → 46390c56d646b293 / 949fca71062c9458 → 4454d3f107b628f5 /
//   d708d2167aba3919 → ad03a0cfc21ba139 / 9248f179de6913ce → 8403dc2ab148792b。
// 2026-11-29 重钉（Strategy 1 V2 intent authoring 护栏批）：`mesh-authoring.md` 新增
//   Global-Complete, Intent-Delta 与 Local-first guardrails (hard-validated)；v1/reflect/patch 值零变化。
//   旧 → 新：ae82d2ce8bd869f5 → b335572ae084352d / de799413cb4820ef → 4ea05988d666ee96 /
//   86121a6717b2642e → 0e740f19acb90960 / 75088ddaba07bfd8 → e3f696e5b3023d3c。
// 2026-12-05 重钉（mesh-authoring 写作纪律去字段路径）：把 `context.opponent.kind == "unknown_deck"`
//   改成作者上下文散文（对手牌组未知时起草的 general 臂），修 prompt-field-drift 的 CG-L4-01 白名单漂移；
//   仅 author 值动，v1/reflect/patch 值零变化（本文件机检）。
//   旧 → 新：b335572ae084352d → a6d6acb1ec9af4b2。
author: "a6d6acb1ec9af4b2",
    // 49a2e1f63d14bf12 → db603d46f03c9722
        // 2026-09-18 重钉（第六次）：db603d46f03c9722 → 93781a9b8efc9293（同上）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：93781a9b8efc9293 → 4c10acd319eae85d（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：a1cb8981bb826a95 → 00fa11a0c9e9248a（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：00fa11a0c9e9248a → 77ea3c519c8bb01b（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：77ea3c519c8bb01b → b962659bc810ca1c（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：b962659bc810ca1c → 70be903cde6857ac（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-09 重钉（L1-10 整局计数批）：2b0c289ec9e4cbfa → 1c5310bccab80fb7（同上）
authorHarness: "a1df8d476defd8a0",
    // 7556e2ba8184ccdb → 6a55eb681371f4c8
        // 2026-09-18 重钉（第六次）：6a55eb681371f4c8 → 9735bab271916286（同上）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：9735bab271916286 → 352849a20fc249d3（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：9f3409c3b1c429c1 → b675312baa225f13（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：b675312baa225f13 → d10ee938be6f4cbc（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：d10ee938be6f4cbc → 75c56fca1eecc2c7（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：75c56fca1eecc2c7 → 240fbb9be84e9374（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-09 重钉（L1-10 整局计数批）：5d940d1f13d10b2d → a9538fe84bbb2251（同上）
// 2026-11-11 重钉（t5 受限 prompt 修复批）：678baf312144adee → d708d2167aba3919（candidates-author.md 新增 mechanisms 数组一行；reflect/compose 侧零变化）
authorCandidates: "2ffc6b7204ad0646",
    // 399049979f53db7e → 102480492aacbea2
        // 2026-09-18 重钉（第六次）：102480492aacbea2 → 03ef6a9e8799f031（压缩 off + 序列 on ⇒ 基座 + sequence-fields）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：03ef6a9e8799f031 → ebda8df7d5604b23（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：591e81868951f199 → 9feec3f78cf8a58d（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：9feec3f78cf8a58d → 5194978cf6d0ef6b（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：5194978cf6d0ef6b → 9777f6042577f1a8（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：9777f6042577f1a8 → 38355946c14514e2（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-09 重钉（L1-10 整局计数批）：9a2f96c06bfcc0df → d92aa8002b5a81be（压缩 off + 序列 on ⇒ 仍拼 sequence-fields.md）
authorCompressionOff: "daf8051ca4568bc3",
  } as const

  it("v1 臂 == 缺省（显式传 v1 不改变字节；v1 臂 sha 见 ON_BASELINE 注释）", () => {
    expect(authorSystemPrompt("on", "on", "v1")).toBe(AUTHOR_SYSTEM_PROMPT)
    expect(authorSystemPrompt("on", "on", "v1")).toBe(authorSystemPrompt("on", "on"))
    expect(planSchemaSpec("on", "v1")).toBe(PLAN_SCHEMA_SPEC)
    for (const marker of V2_MARKERS) {
      expect(AUTHOR_SYSTEM_PROMPT).not.toContain(marker)
      expect(REFLECT_SYSTEM_PROMPT).not.toContain(marker)
      expect(REFLECT_SYSTEM_PROMPT_ENGINE_ONLY).not.toContain(marker)
    }
    expect(AUTHOR_SYSTEM_PROMPT).not.toContain("Global-Complete, Intent-Delta")
    expect(AUTHOR_SYSTEM_PROMPT).not.toContain("Local-first guardrails (hard-validated)")
    // 存量基线常量与 OFF/ON_BASELINE 同源（2026-09-21 fast/slow 口径债批重钉后取新值；
    // 2026-10-04 opp.estimate.* 进恒定注入闭集批次随基座再钉；
    // 2026-10-04 晚 ②批（worked example 入闭集）再钉；
    // 2026-10-04 晚 ③批（L461 收窄 + estimate 反例条款）再钉；
    // 2026-10-04 晚 ④批（estimate 肯定式要求 + 手牌级适用性澄清）再钉）
    expect(sha16(authorSystemPrompt("on", "on"))).toBe("6c459c6eb30c33fb")
    expect(sha16(authorSystemPrompt("off", "off"))).toBe("e3c124221e62db77")
  })

  it("v2 臂：两段文案齐备 + 占位符无残留（author 全路径）", () => {
    const v2 = authorSystemPrompt("on", "on", "v2")
    for (const marker of V2_MARKERS) expect(v2).toContain(marker)
    expect(v2).not.toMatch(/@@[A-Z_]+@@/)
    expect(v2).not.toMatch(/\{\{[A-Z_]+\}\}/)
    // V2 spec 段落在 schema 章节内（plan-schema-spec 末尾），authoring 纪律在 {{GAME_RULES}} 之后
    expect(v2.indexOf("# GamePlanV2 intent layer")).toBeGreaterThan(v2.indexOf("# GamePlanV1 rule semantics"))
    expect(v2.indexOf("# Intent mesh authoring")).toBeGreaterThan(v2.indexOf("# GamePlanV2 intent layer"))
    expect(v2).toContain("Global-Complete, Intent-Delta")
    expect(v2).toContain("Local-first guardrails (hard-validated)")
    for (const p of [
      buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2"),
      buildCandidatesSystemPrompt(3, "on", "on", "v2"),
      buildAuthorSystemPrompt(false, undefined, "on", "on", "v2"),
    ]) {
      expect(p).toContain("# GamePlanV2 intent layer")
      expect(p).toContain("# Intent mesh authoring")
      expect(p).not.toMatch(/@@[A-Z_]+@@/)
    }
  })

  it("v2 臂 sha 基线（重钉见 V2_BASELINE 注释）", () => {
    expect(sha16(authorSystemPrompt("on", "on", "v2"))).toBe(V2_BASELINE.author)
    expect(sha16(buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2"))).toBe(V2_BASELINE.authorHarness)
    expect(sha16(buildCandidatesSystemPrompt(3, "on", "on", "v2"))).toBe(V2_BASELINE.authorCandidates)
    expect(sha16(authorSystemPrompt("off", "on", "v2"))).toBe(V2_BASELINE.authorCompressionOff)
  })

  it("parity：v2 精确删去两段片段 == v1（逐字节，无残留/无多余空行）", () => {
    const meshAuthoring = task9PromptText(fragment("mesh-authoring"), false)
    // mesh-v2-spec 末尾新增 `@@INTENT_SCRIPT@@` 占位行（方案 B P1）：本用例取 option-sequences
    // 缺省（off）⇒ 该占位行连同行尾删除，提示词里的副本 = 磁盘片段去掉占位行的形态。
    const meshV2Spec = fragment("mesh-v2-spec").split("\n@@INTENT_SCRIPT@@").join("")
    const cutSection = (s: string, frag: string) => s.split(`\n${frag}\n`).join("")
    // 压缩态取相同值以隔离「起草形态」这一个自变量；序列设施态同理（两种都测）
    for (const [compression, sequence] of [["on", "on"], ["off", "off"]] as const) {
      const v2 = authorSystemPrompt(compression, sequence, "v2")
      const v1 = authorSystemPrompt(compression, sequence, "v1")
      expect(cutSection(cutSection(v2, meshAuthoring), meshV2Spec)).toBe(v1)
    }
  })

  it("schema 章节：v2 spec 段只在 strategyForm=v2 出现；reflect 恒 v1（P3 才接线）", () => {
    expect(planSchemaSpec("on", "v2")).toContain("# GamePlanV2 intent layer")
    expect(planSchemaSpec("on", "v1")).not.toContain("# GamePlanV2 intent layer")
    expect(planSchemaSpec("off", "v2")).not.toContain("@@SEQUENCE_FIELDS@@")
    expect(planSchemaSpec("off", "v2")).toContain("# GamePlanV2 intent layer")
    for (const evidence of ["oracle", "engine-only"] as const) {
      expect(reflectSystemPrompt(evidence, "on", "on")).not.toContain("# GamePlanV2 intent layer")
    }
  })

  it("parseStrategyForm：缺省 = v1；显式 v1/v2 接受；非法值抛错（不静默兜底）", () => {
    expect(parseStrategyForm(undefined)).toBe("v1")
    expect(parseStrategyForm("v1")).toBe("v1")
    expect(parseStrategyForm("v2")).toBe("v2")
    expect(() => parseStrategyForm("V2")).toThrow()
    expect(() => parseStrategyForm("on")).toThrow()
  })

  it("authorSystemPromptFor 把 strategyForm 透传到各路径（旁档与实发提示词同源）", () => {
    const base = { candidates: undefined, turns: 1, moduleBudget: 12, perTurnModules: 4, compressionPrompt: "on" } as const
    expect(authorSystemPromptFor({ ...base, strategyForm: "v2" })).toBe(authorSystemPrompt("on", "on", "v2"))
    expect(authorSystemPromptFor({ ...base, strategyForm: "v2", candidates: 3 }))
      .toBe(buildCandidatesSystemPrompt(3, "on", "on", "v2"))
    expect(authorSystemPromptFor({ ...base, strategyForm: "v2", turns: 4 }))
      .toBe(buildAuthorSystemPrompt(true, { maxTurns: 4, moduleBudget: 12, perTurnModules: 4 }, "on", "on", "v2"))
    // 缺省 = v1（缺省参数不改变既有行为）
    expect(authorSystemPromptFor(base)).toBe(authorSystemPrompt("on", "on"))
  })

  it("v2 prompt 文案纯英文（prompt 英文纪律；无中文残留）", () => {
    for (const name of ["mesh-authoring", "mesh-v2-spec"]) {
      expect(/[\u4e00-\u9fff]/.test(fragment(name))).toBe(false)
    }
    // authoring 纪律段（片段的渲染结果）同样纯英文；其后的 game-rules / planning advice
    // 是既有文案（含中文卡名），不属于本轮新增面
    const v2 = authorSystemPrompt("on", "on", "v2")
    const start = v2.indexOf("# Intent mesh authoring")
    const end = v2.indexOf("# Two-layer portfolio drafting discipline")
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    expect(/[\u4e00-\u9fff]/.test(v2.slice(start, end))).toBe(false)
  })

  // ── -07（2026-11-23）V2 提示硬契约机检：H1（min 缺省=不闸）/ H2（rules 必填可空）/
  //    M4（version 判别键，V1+intents 不许静默）────────────────────────────────
  it("V2 硬契约文案：rules 必填可空 / horizon.min 缺省=不闸 / version 判别键", () => {
    const spec = fragment("mesh-v2-spec")
    // H2：rules 是必填键、可为空数组（边-only / script-only 意图也必须写 []）
    expect(spec).toContain("**`rules` is a required key on every intent**")
    expect(spec).toContain('still writes `"rules": []`')
    expect(spec).toContain("REQUIRED key (may be [])")
    // H1：min 缺省 = 无下界（success/fail 在进入后第一个决策点即可触发）
    expect(spec).toContain("**Omitting `horizon.min` means there is no lower bound**")
    expect(spec).toContain("may fire at the first decision point after entry")
    // M4：version 是判别键；V1+intents 会被拒（不是静默忽略）
    expect(spec).toContain("**`version` is the discriminator**")
    expect(spec).toContain('A plan that declares `"version": "GamePlanV1"` and still carries an `intents` key is rejected by validation')
    expect(spec).toContain("remove the `intents` key entirely")

    const authoring = fragment("mesh-authoring")
    // H2：作者纪律必须写「先声明 rules（可为 []），再有规则或出边」
    expect(authoring).toContain("declare `rules` on every intent")
    expect(authoring).toContain("a non-empty `script.steps` is an action policy even with `rules: []` and no edges")
    expect(authoring).not.toContain("an intent with neither is a shell that can never act")
    expect(authoring).toContain('use `"rules": []`')
    // H1：min 缺省不放宽 gate 语义（缺省 = 无下界）
    expect(authoring).toContain("**omitting `min` means there is no lower bound**")
    // M4：有因退化（写 V1）必须去掉 intents 键
    expect(authoring).toContain("must **not** carry an `intents` key at all")

    // 渲染结果同样带这两句（防止片段被拼装遗漏）
    const v2 = authorSystemPrompt("on", "on", "v2")
    expect(v2).toContain("**`rules` is a required key on every intent**")
    expect(v2).toContain("**`version` is the discriminator**")
  })
})

describe("intent script 宏动作序列开关（--option-sequences on|off；方案 B P1/P2）", () => {
  const sha16 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16)
  const fragment = (name: string) => readFileSync(fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url)), "utf-8").replace(/\r\n/g, "\n").replace(/\n$/, "") // 行尾归一：与 plan-prompts.ts 的 loadPrompt 同口径（工作树里部分片段文件是 CRLF）
  /** ⑩/⑪（author 侧，v2 && on 嵌套门控）的独有锚点（严格 ⑩/⑪ 专属：⑫ 里不得出现） */
  const AUTHOR_SCRIPT_MARKERS = [
    "# Intent scripts (`script`): an ordered action sequence inside one intent",
    "## Array order: the one exception in GamePlanV2",
    "script.steps[]` is the only array in GamePlanV2 whose array order carries semantics",
    "## Script steps outrank the intent's rules",
    "## Step policies: what happens when a step does not go through",
    "## Exhaustion: `after_exhausted`",
    "Coverage: a script only ever acts on `method = action`",
    "// wrong: steps have no priority",
    "**Keep the script — do not delete the script to satisfy rule economy.**",
    "**Entry reachability — never gate a script intent on the payoff's scarce conditions.**",
    "**Checkpoint reachability — one step, one high-hit observation.**",
  ] as const
  /** ⑩ 的 P2 策略词表锚点（⑫ 的压缩 schema 里也有这些词 ⇒ 单独按片段文件机检，不进上面的列表） */
  const SCRIPT_POLICY_TOKENS = ["abort", "next-step", "skip-step", "fallback-to-rules", "after_exhausted", '"restart"'] as const
  /** ⑫（reflect 侧，仅 optionSequences 门控）的独有锚点 */
  const REFLECT_READOUT_MARKERS = [
    "## Script step readouts (`intent:<id>:script:<k>`)",
    "Compact `script` schema (so you can rewrite one)",
    "### When to use `revise_script` (and when not to)",
    "Revising a script with a patch op",
    "revise_script",
    "Do not delete a script step because of `thenMiss`",
    "freeze that sequence into a script",
  ] as const
  /**
   * on 臂（压缩 on + 序列 on + 起草形态 v2 + option-sequences on）系统提示词的 sha256 前 16 hex。
   *
   * **本批的硬验收（off 态严格不变）不靠这些常量**：它由下面「验收①：off 臂 == 缺省 == 改动前基线」
   * 用例机检——`authorSystemPrompt(mode, seq, "v2")` / `reflectSystemPrompt(ev, mode, seq)`
   * （第三/第五形参缺省 = "off"）与显式传 "off" 的字节必须与 `OFF/ON/V2/PATCH_BASELINE`
   * **逐字相同**（即 `optionSequences=off` 等于改动前）。
   * 这里重钉的是 **on 臂的新基线**（照抄 OFF_BASELINE / ON_BASELINE 的双基线手法）。
   *
   * P2 重钉原因：⑩ `intent-script.md` 改写为完整策略值表 + `after_exhausted`（restart），
   * ⑪ 第 3 条改写，新增 ⑫ `reflect-script-readout.md` 装配进 reflect 两变体 ⇒ **on 臂全动**；
   * off 臂 14 条基线零变化（占位行删除语义未动）。
   *
   * **复核命令**（一次打印本 describe 的 on 臂基线；gnx -e 只接受单行代码）：
   *   pnpm exec gnx -e 'const c=require("node:crypto");const s=(x)=>c.createHash("sha256").update(x,"utf-8").digest("hex").slice(0,16);const P={maxTurns:6,moduleBudget:12,perTurnModules:4,maxPatchOps:8};import("./src/runtime/plan-oneshot/cli/plan-prompts.ts").then((p)=>{const rows=[["OS.author",p.authorSystemPrompt("on","on","v2",[],"on")],["OS.authorHarness",p.buildAuthorSystemPrompt(true,P,"on","on","v2",[],"on")],["OS.authorCandidates",p.buildCandidatesSystemPrompt(3,"on","on","v2",[],"on")],["OS.authorCompressionOff",p.authorSystemPrompt("off","on","v2",[],"on")],["OS.reflectOracle",p.reflectSystemPrompt("oracle","on","on",[],"on")],["OS.reflectEngineOnly",p.reflectSystemPrompt("engine-only","on","on",[],"on")],["OS.reflectOracleCompressionOff",p.reflectSystemPrompt("oracle","off","on",[],"on")],["OS.reflectEngineOnlyCompressionOff",p.reflectSystemPrompt("engine-only","off","on",[],"on")],["OS.patchOracleHarness",p.buildReflectSystemPrompt(true,P,true,"oracle","on","on",[],"on")],["OS.patchEngineOnlyHarness",p.buildReflectSystemPrompt(true,P,true,"engine-only","on","on",[],"on")],["OS.patchOracleHarnessCompressionOff",p.buildReflectSystemPrompt(true,P,true,"oracle","off","off",[],"on")],["OS.patchEngineOnlyHarnessCompressionOff",p.buildReflectSystemPrompt(true,P,true,"engine-only","off","off",[],"on")]];for(const [k,v] of rows)console.log(k.padEnd(40),s(v))})'
   */
  // 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：**12 值全部再动**——on 臂照旧拼基座
  // `plan-schema-spec.md`（唯一断点 = 封闭字段清单新增 `opp.estimate.*` 一行）：
  // author ab97bdbe9b9634a6 → c771feaf250f02c2 / authorHarness 7592a641dee0b766 → af29b802dc03a16d /
  // authorCandidates 88bef351734a0bc6 → faee3d538a5bb76a / authorCompressionOff 008cd5ef36293e96 → 7887ddd2fa9db1a9 /
  // reflectOracle 8d16a83f132656be → 142610cc82c3815a / reflectEngineOnly 37d47d5ac2adadd0 → 4479a7c02151c04c /
  // reflectOracleCompressionOff 972167921f069509 → 241fa7aa19443d65 / reflectEngineOnlyCompressionOff fcdba8617b9497cb → dbd96c84c8174adb /
  // patchOracleHarness 01ab3f76c22ff548 → 4bd8a4b33f6d5e4c / patchEngineOnlyHarness a3d4d8a5707c5aaa → 80a9aff9983b1edc /
  // patchOracleHarnessCompressionOff 7f7e1cf23c2a3299 → 9f320e9a238108da / patchEngineOnlyHarnessCompressionOff 27917e8d50c6c5ff → 20b2b7e7ec0d4cca。
  // 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：**12 值再次全部再动**——基座 estimate
  // 条目紧邻新增 blind-spot 处方 + 最小范例行（on 臂照旧拼基座）。①批值 → ②批值：
  // c771feaf250f02c2 → 24eb14d71298ed45 / af29b802dc03a16d → 6a392807e0afe9b7 /
  // faee3d538a5bb76a → ce128a7dadc02907 / 7887ddd2fa9db1a9 → 274efec2823b9bd8 /
  // 142610cc82c3815a → 408f010a9c7b20c3 / 4479a7c02151c04c → ab5ff29bca141966 /
  // 241fa7aa19443d65 → 1d154bd93e97e4a9 / dbd96c84c8174adb → db7dd486e4bff0ac /
  // 4bd8a4b33f6d5e4c → 3203118d883a88ba / 80a9aff9983b1edc → ada650f5a7dfbd6e /
  // 9f320e9a238108da → 00f802cdb23b9b72 / 20b2b7e7ec0d4cca → 1f074c937235aa73。
  // 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：**12 值第三次全部再动**——基座 L15 追加
  // 「Never substitute opp.threat.burstP/burstReady/lethalP for these …」反例句，且 author 臂另拼
  // author-system.md / harness-protocol-author.md 的 General 层限定半句（on 臂照旧拼基座 + author 面）。
  // ②批值 → ③批值：24eb14d71298ed45 → 11d2a988e81cee27 / 6a392807e0afe9b7 → cf4f5df55dda7ab8 /
  // ce128a7dadc02907 → da8e924ff719591d / 274efec2823b9bd8 → aa8150ad27aec985 /
  // 408f010a9c7b20c3 → dff8f2e609d66021 / ab5ff29bca141966 → 3f77f911b1a187b9 /
  // 1d154bd93e97e4a9 → 102c9eb895e8240f / db7dd486e4bff0ac → e1fb9f12226a1246 /
  // 3203118d883a88ba → bd955c0f046de899 / ada650f5a7dfbd6e → 4a77c45be1df8931 /
  // 00f802cdb23b9b72 → b7644796600fc53c / 1f074c937235aa73 → c6d6599addd12b4a。
  // 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：**12 值第四次全部再动**——基座 L15
  // 在反例句之后追加「Affirmative requirement（known_deck / mirror：中段防守规则必须含至少一个
  // opp.estimate.* 合取项；只有 opp.threat.* 的中段防守 = 不完整规则）+ hand-level 适用性澄清
  // （holdP/response.* 与对手出战角色无关，不得以「不知道对手谁出战」为由省略）」。
  // ③批值 → ④批值：11d2a988e81cee27 → 51f34a3b127a1d69 / cf4f5df55dda7ab8 → ac0a79a26a03f664 /
  // da8e924ff719591d → 2d858f2a5a35c92b / aa8150ad27aec985 → 2138a014f54cb6de /
  // dff8f2e609d66021 → ef2a3b814a78a5ad / 3f77f911b1a187b9 → 58e117ec256c94bc /
  // 102c9eb895e8240f → 90034e4c2d979650 / e1fb9f12226a1246 → 73517206bd6403ef /
  // bd955c0f046de899 → 18282c443faf65ec / 4a77c45be1df8931 → 749d3c7e0d83b779 /
  // b7644796600fc53c → f196bc17d4a5da6f / c6d6599addd12b4a → 5c18322dfb00987a。
  // 2026-10-05 重钉（L1-3/L1-5 K1b；同基座断点）：**12 值全部再动**——基座
  // `plan-schema-spec.md` 新增 `scoreWeights` / `values` 文档（三档旗标态都拼基座）。
  // ④批值 → 本批值：51f34a3b127a1d69 → a96961ced0715bec / ac0a79a26a03f664 → d91a7f6185c03c61 /
  // 2d858f2a5a35c92b → 3cbdae4627bcf251 / 2138a014f54cb6de → 382423e2bf611563 /
  // ef2a3b814a78a5ad → b96e5820464491db / 58e117ec256c94bc → 1ea7836d47af11cd /
  // 90034e4c2d979650 → 9d77ebdc8a4c3062 / 73517206bd6403ef → fae6149f94722e48 /
  // 18282c443faf65ec → 03dfb82aed783df6 / 749d3c7e0d83b779 → dfcf4f9b8bfef5f8 /
  // f196bc17d4a5da6f → 621493514fd3bb5e / 5c18322dfb00987a → 4ee96074e138f015。
  // `--decision-discipline` 8 条片段 sha **零变化**（片段文件未动，7e3d1639f977e39b 仍是本批不变证据）。
  // 2026-10-09 重钉（L1-10 整局计数批）：**12 值里 10 条再动**（author 四条 + reflect 四条 + patch 两条）
  // ——唯一断点 = 序列 on 通道 `sequence-fields.md`；`patch*HarnessCompressionOff` 两条 = 序列 off
  // ⇒ `621493514fd3bb5e` / `4ee96074e138f015` 逐字节不变（本批的 off 臂不变证据）。
  // 逐条对照：a96961ced0715bec→8ea40c52f3b2ea33（author）/ d91a7f6185c03c61→c603457803550d21
  // （authorHarness）/ 3cbdae4627bcf251→48d7d2fa88b45719（authorCandidates）/ 382423e2bf611563→
  // 3fdda770dfb82627（authorCompressionOff）/ b96e5820464491db→8939fef0669719d4（reflectOracle）/
  // 1ea7836d47af11cd→eaf2a8566736c480（reflectEngineOnly）/ 9d77ebdc8a4c3062→0103c8b13840be9b
  // （reflectOracleCompressionOff）/ fae6149f94722e48→3aae69684ca90f60（reflectEngineOnlyCompressionOff）
  // / 03dfb82aed783df6→daecd5c6f9f6cdb0（patchOracleHarness）/ dfcf4f9b8bfef5f8→4512e826dcc13067
  // （patchEngineOnlyHarness）。
  // 2026-10-09 重钉（L1-6 调和可达性字段批）：**12 值里 10 条再动**（author 四条 + reflect 四条 +
  // patch 两条）——唯一断点 = 序列 on 通道 `sequence-fields.md`（调和可达性字段组）；
  // `patch*HarnessCompressionOff` 两条 = 序列 off ⇒ `621493514fd3bb5e` / `4ee96074e138f015`
  // 逐字节不变（本批的 off 臂不变证据）。逐条对照：8ea40c52f3b2ea33→18d815bf6e6e152d（author）/
  // c603457803550d21→31aeee1ff4d7299c（authorHarness）/ 48d7d2fa88b45719→2668983d78823486
  // （authorCandidates）/ 3fdda770dfb82627→195f5a9456d37760（authorCompressionOff）/
  // 8939fef0669719d4→ee54490f414e6791（reflectOracle）/ eaf2a8566736c480→4c8e0338deab2674
  // （reflectEngineOnly）/ 0103c8b13840be9b→8471ec79e451f1cb（reflectOracleCompressionOff）/
  // 3aae69684ca90f60→59bb88bdd85c9909（reflectEngineOnlyCompressionOff）/
  // daecd5c6f9f6cdb0→14234d0172d4bbcc（patchOracleHarness）/ 4512e826dcc13067→5b8e234cbbc9298b
  // （patchEngineOnlyHarness）。
  // 2026-10-09 重钉（L1-9 骰预算批）：**12 值全部再动**——断点 = 基座 budget 段（三档共拼）+ 序列 on 通道
  //   `self.diceSpentThisTurn`；本批 `patch*HarnessCompressionOff` 两条**也变**（基座动了，不再是 off 臂不变证据）：
  //   621493514fd3bb5e → 4f4154af35b46a38 / 4ee96074e138f015 → a3d5fd16718be59d。逐条对照见文件头 2026-10-09 段。
  // L1-4-2（2026-10-09）：reflect 两变体与 patch 臂共 8 条再动（同模板）；author 四条不变。
  // 2026-10-11 重钉（本批 = 修复批②：顶层段 op + claim 纪律统一）：**8 条 reflect 值再动、
  //   author 四条仍不变**（断点仍是两个 reflect 模板 + 其 harness-protocol 派生；author 路径零改动
  //   ⇒ 四条 author 值第三次作为不变证据）。逐条：ec58eef70856987f→9bc3567682a60406（reflectOracle）/
  //   81f6586d27764774→da9bb058c33008ae（reflectEngineOnly）/
  //   abf1cf2daebf42d4→8cf7f61a5a58837b（reflectOracleCompressionOff）/
  //   232a0069295c74b0→19b535869660b295（reflectEngineOnlyCompressionOff）/
  //   72ea0c110209e398→5917ca0a3c324140（patchOracleHarness）/
  //   051e0b56d47c2b38→c8f644fea19b0959（patchEngineOnlyHarness）/
  //   969433fee505fa95→a451074c64c1767e（patchOracleHarnessCompressionOff）/
  //   930f7146d6454029→cb1d7ed0f9ca82ec（patchEngineOnlyHarnessCompressionOff）。
  // 2026-10-27 重钉（D2 opening 求值口径修正批）：patch 四值随 harness-patch-reflect.md:208
  //   的 D2 括号改写而再动（脚本读出片段之上的协议章节）：5ec8a8f6b3e7b8e4 → 8f2ba59fc3454a41 /
  //   34050bfd92ef76bb → a3f103ab529d4d15 / b3cdd043fe0cf87c → 157ba66fccd7e61e /
  //   7f0c8ec9cd514062 → fc7c8f937b7e1081；author 四值与 reflect 非 patch 四值零变化。
  // 2026-11-23 重钉（-07 V2 执行器与提示硬契约批）：author 四值再动——`intent-script.md`
  //   Example 1 补声明 `recharge_2203`（修悬空边）+ 两处 intent 显式带 `rules` 键，
  //   ⑩ 片段字节变化；reflect 四值 / patch 四值零变化（⑫ 与 patch 章节未动，机检）。
  //   旧 → 新：784d9b00687fbe9a → e9c412c4418e9c7a / c1f65885604b56d7 → 92cfc6692a8efa3d /
  //   0884a00e9cc92581 → a25bbe4d0289a26f / d6999e7f1f66d15f → e559b5cf19cbef6a。
  // 2026-11-29 重钉（Strategy 1 V2 intent/script authoring 护栏批）：author 四值随 `mesh-authoring.md`
  //   与 `intent-script-advice.md` 再动；reflect 四值 / patch 四值零变化。
  //   旧 → 新：0fabd0cdcf1e7b53 → 77f4c40f128c9fc1 / 883f895f06e082a6 → 5537803a75eece96 /
  //   c9afd171cc3146b3 → b772afeafe30aa5e / 4252166a8631caf3 → bfbae3e2f6630bd3。
  // 2026-12-02 重钉（reflect-system*.md zero-hit 豁免 + harness-patch-reflect.md `sets/setsTurn: null`）：
  //   仅 reflect/patch 8 条变动，author 4 条零变化。
  // 2026-12-05 重钉（mesh-authoring 写作纪律去字段路径，同 V2_BASELINE）：仅 author 值动。
  //   旧 → 新：77f4c40f128c9fc1 → 17b90b10742e9249。
  const SCRIPT_ON_BASELINE = {
    author: "17b90b10742e9249",
    authorHarness: "43155e67d7cd68bb",
    // 2026-11-11 t5 受限 prompt 修复批：7569447a5e0b222b → 0884a00e9cc92581（同上，仅 candidates 段变化）
    authorCandidates: "888c7ca9f07ce3e8",
    authorCompressionOff: "5cdd4597e5a05e29",
    reflectOracle: "61e7ab5d14b89235",
    reflectEngineOnly: "eecb60c0c16881f1",
    reflectOracleCompressionOff: "136c0ea0e93f5f2c",
    reflectEngineOnlyCompressionOff: "e01869c9a891bcfa",
    patchOracleHarness: "cb9ff9019388e846",
    patchEngineOnlyHarness: "c69210d795df2c5b",
    patchOracleHarnessCompressionOff: "09a9912ff1711409",
    patchEngineOnlyHarnessCompressionOff: "9a530ed0b43cf37d",
  } as const

  it("验收①：off 臂 == 缺省 == 改动前基线（显式 off 不改变任何字节）", () => {
    // 缺省（第五形参不传）与显式 "off" 必须同字节
    expect(authorSystemPrompt("on", "on", "v2")).toBe(authorSystemPrompt("on", "on", "v2", [], "off"))
    expect(reflectSystemPrompt("oracle", "on", "on")).toBe(reflectSystemPrompt("oracle", "on", "on", [], "off"))
    expect(reflectSystemPrompt("engine-only", "on", "on")).toBe(reflectSystemPrompt("engine-only", "on", "on", [], "off"))
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on")).toBe(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on", [], "off"))
    // L1-4-2（2026-10-09）：本列表里 8 条 reflect 值随两个 reflect 模板同批换新（author 六条不变）。
    // 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：下列 14 值与 OFF/ON/V2/PATCH_BASELINE
    // 同步换新（本用例是「off 态严格不变」的独立复列，随基座动）。
    // 2026-10-04 晚 ②批（worked example 入闭集）：14 值再次同步换新。
    // 2026-10-04 晚 ③批（L461 收窄 + estimate 反例条款）：14 值第三次同步换新。
    // 2026-10-04 晚 ④批（estimate 肯定式要求 + 手牌级适用性澄清）：14 值第四次同步换新。
    // 且 = 改动前基线（14 个十六进制值与同文件 OFF/ON/V2/PATCH_BASELINE 常量**同源**，
    // 此处按既有约定重列一遍：本 describe 在自己的作用域内独立机检"off 态严格不变"这条硬验收）
    // 2026-10-11 重钉（本批 = 修复批②：顶层段 op + claim 纪律统一）：**8 条 reflect 值同步换新、
    // author 六条（OFF.author / ON.author / V2 四条）零变化**（断点在 reflect 模板，author 路径未动）。
    expect(sha16(authorSystemPrompt("off", "off"))).toBe("e3c124221e62db77") // OFF_BASELINE.author
    expect(sha16(reflectSystemPrompt("oracle", "off", "off"))).toBe("b8e975e501987303") // OFF_BASELINE.reflectOracle
    expect(sha16(reflectSystemPrompt("engine-only", "off", "off"))).toBe("9dc8014cb9d51f22") // OFF_BASELINE.reflectEngineOnly
    expect(sha16(authorSystemPrompt("on", "on"))).toBe("6c459c6eb30c33fb") // ON_BASELINE.author
    expect(sha16(reflectSystemPrompt("oracle", "on", "on"))).toBe("2e8962f63f2fb2da") // ON_BASELINE.reflectOracle
    expect(sha16(reflectSystemPrompt("engine-only", "on", "on"))).toBe("dfd8437f6a1db256") // ON_BASELINE.reflectEngineOnly
    // (strategyForm=v2, optionSequences=off) 四条 = 改动前 V2_BASELINE（本批最关键的一条）
    expect(sha16(authorSystemPrompt("on", "on", "v2", [], "off"))).toBe("a6d6acb1ec9af4b2") // V2_BASELINE.author
    expect(sha16(buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2", [], "off"))).toBe("a1df8d476defd8a0") // V2_BASELINE.authorHarness
    // 2026-11-11 t5 受限 prompt 修复批：678baf312144adee → d708d2167aba3919
    expect(sha16(buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "off"))).toBe("2ffc6b7204ad0646") // V2_BASELINE.authorCandidates
    expect(sha16(authorSystemPrompt("off", "on", "v2", [], "off"))).toBe("daf8051ca4568bc3") // V2_BASELINE.authorCompressionOff
    // PATCH 四值（optionSequences 显式 off 与缺省同字节；reflect 路径的 ⑫ 占位行删除）
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on", [], "off"))).toBe("0c84454720c91695") // PATCH_BASELINE.oracleHarness
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off"))).toBe("317da2a7725649db") // PATCH_BASELINE.engineOnlyHarness
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "off", "off", [], "off"))).toBe("7ac349b334695955") // PATCH_BASELINE.oracleHarnessCompressionOff
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "off", "off", [], "off"))).toBe("53c508f62066ed1c") // PATCH_BASELINE.engineOnlyHarnessCompressionOff
  })

  it("off 臂：⑩⑪⑫ 三组文案全部不拼、占位符不残留（author / reflect / patch 全路径）", () => {
    const offs = [
      authorSystemPrompt("on", "on", "v2"),
      authorSystemPrompt("off", "on", "v2"),
      authorSystemPrompt("on", "off", "v2"),
      buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2"),
      buildCandidatesSystemPrompt(3, "on", "on", "v2"),
      buildAuthorSystemPrompt(false, undefined, "on", "on", "v2"),
      authorSystemPromptFor({ candidates: undefined, turns: 1, moduleBudget: 12, perTurnModules: 4, compressionPrompt: "on", strategyForm: "v2" }),
      reflectSystemPrompt("oracle", "on", "on"),
      reflectSystemPrompt("engine-only", "on", "on"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on"),
      buildReflectSystemPrompt(false, undefined, false, "engine-only"),
    ]
    for (const p of offs) {
      for (const m of [...AUTHOR_SCRIPT_MARKERS, ...REFLECT_READOUT_MARKERS]) expect(p).not.toContain(m)
      expect(p).not.toContain("@@INTENT_SCRIPT@@")
      expect(p).not.toContain("@@INTENT_SCRIPT_ADVICE@@")
      expect(p).not.toContain("@@REFLECT_SCRIPT_READOUT@@")
      expect(p).not.toMatch(/@@[A-Z_]+@@/)
    }
    // schema 层：v2+off 的占位行连同行尾删除（片段文件尾行 → off 态必须走"文本末尾"兜底分支）
    expect(planSchemaSpec("on", "v2", "off")).toBe(planSchemaSpec("on", "v2"))
    expect(planSchemaSpec("on", "v2", "off")).not.toContain("@@INTENT_SCRIPT@@")
    expect(planSchemaSpec("on", "v2")).not.toContain("@@INTENT_SCRIPT@@")
  })

  it("author on 臂：schema 章节（⑩）与 Planning advice 续写（⑪）齐备，且只在 v2 出现", () => {
    const v2on = authorSystemPrompt("on", "on", "v2", [], "on")
    for (const m of AUTHOR_SCRIPT_MARKERS) expect(v2on).toContain(m)
    expect(v2on).not.toMatch(/@@[A-Z_]+@@/)
    expect(v2on).not.toMatch(/\{\{[A-Z_]+\}\}/)
    // P2 口径：⑩ 片段里四个策略值与 after_exhausted/restart 齐备，P1 的收窄声明已删除
    const scriptFrag = fragment("intent-script")
    for (const token of SCRIPT_POLICY_TOKENS) expect(scriptFrag).toContain(token)
    expect(scriptFrag).not.toContain("this build accepts ONLY")
    expect(scriptFrag).not.toContain("What this build accepts")
    expect(scriptFrag).not.toContain("unknown value")
    // ⑪ 第 3 条已是 P2 口径（不再写"只能 abort"）
    expect(fragment("intent-script-advice")).not.toContain("the only stop policy in this build")
    // ⑩ 落在 mesh-v2-spec 段内（# GamePlanV2 intent layer 之后）；⑪ 落在 Planning advice 列表内
    expect(v2on.indexOf("# Intent scripts (`script`)")).toBeGreaterThan(v2on.indexOf("# GamePlanV2 intent layer"))
    expect(v2on.indexOf("# Intent scripts (`script`)")).toBeLessThan(v2on.indexOf("# Intent mesh authoring"))
    expect(v2on.indexOf("**Keep the script")).toBeGreaterThan(v2on.indexOf("# Planning advice"))
    // author 臂不含 ⑫（reflect 侧读数片段；author-system.md 无该占位行）
    for (const m of REFLECT_READOUT_MARKERS) expect(v2on).not.toContain(m)
    // 全 author 路径同源（harness / candidates / compression off）
    for (const p of [
      buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2", [], "on"),
      buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "on"),
      authorSystemPrompt("off", "on", "v2", [], "on"),
    ]) {
      expect(p).toContain("# Intent scripts (`script`)")
      expect(p).toContain("**Keep the script")
      expect(p).not.toMatch(/@@[A-Z_]+@@/)
    }
  })

  it("reflect on 臂（⑫ 门控只判 optionSequences）：两变体 + patch 臂都拼读数片段，off 时消失", () => {
    for (const p of [
      reflectSystemPrompt("oracle", "on", "on", [], "on"),
      reflectSystemPrompt("engine-only", "on", "on", [], "on"),
      reflectSystemPrompt("oracle", "off", "on", [], "on"),
      reflectSystemPrompt("engine-only", "off", "on", [], "on"),
      buildReflectSystemPrompt(true, PROTOCOL, false, "oracle", "on", "on", [], "on"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on", [], "on"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "on"),
      buildReflectSystemPrompt(false, undefined, false, "engine-only", "on", "on", [], "on"),
    ]) {
      for (const m of REFLECT_READOUT_MARKERS) expect(p).toContain(m)
      expect(p).not.toContain("@@REFLECT_SCRIPT_READOUT@@")
      expect(p).not.toMatch(/@@[A-Z_]+@@/)
    }
    // 位置：落在 `# Decision-point evidence` 节内（`# Output format` 之前）
    const oracleOn = reflectSystemPrompt("oracle", "on", "on", [], "on")
    expect(oracleOn.indexOf("## Script step readouts")).toBeGreaterThan(oracleOn.indexOf("# Decision-point evidence"))
    expect(oracleOn.indexOf("## Script step readouts")).toBeLessThan(oracleOn.indexOf("# Output format"))
    // reflect 恒 v1 ⇒ ⑩⑪（V2 段）在任何 reflect 臂都不出现，即使 option-sequences on
    for (const m of AUTHOR_SCRIPT_MARKERS) expect(oracleOn).not.toContain(m)
    // 压缩控制臂同样受门控（⑫ 与压缩片段相互独立）
    expect(reflectSystemPrompt("oracle", "off", "off", [], "on")).toContain("## Script step readouts")
    // ⑫ 是 optionSequences 单变量：off 态与 on 态只差这一段的字节（逐字节 parity）
    const readout = fragment("reflect-script-readout")
    const cutSection = (s: string, frag: string) => s.split(`\n${frag}\n`).join("")
    expect(cutSection(oracleOn, readout)).toBe(reflectSystemPrompt("oracle", "on", "on"))
    expect(cutSection(reflectSystemPrompt("engine-only", "on", "on", [], "on"), readout)).toBe(reflectSystemPrompt("engine-only", "on", "on"))
    expect(cutSection(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "on"), readout)).toBe(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on"))
  })

  it("嵌套门控：author v1 + on == v1 + off（⑩ 嵌在 mesh-v2-spec 内 ⇒ v1 下两个占位行都不出现）", () => {
    expect(authorSystemPrompt("on", "on", "v1", [], "on")).toBe(authorSystemPrompt("on", "on", "v1"))
    expect(authorSystemPrompt("on", "on", "v1", [], "on")).toBe(AUTHOR_SYSTEM_PROMPT)
    for (const m of [...AUTHOR_SCRIPT_MARKERS, ...REFLECT_READOUT_MARKERS]) expect(authorSystemPrompt("on", "on", "v1", [], "on")).not.toContain(m)
  })

  it("parity：v2+on 精确删去 ⑩ + ⑪ 两段片段 == v2+off（逐字节，无残留/无多余空行）", () => {
    const intentScript = fragment("intent-script")
    const advice = fragment("intent-script-advice")
    const cutSection = (s: string, frag: string) => s.split(`\n${frag}\n`).join("")
    // ⑩ 是独立成段的片段（`\n<片段>\n`）；⑪ 是列表续写（无前置空行 ⇒ `<片段>\n`）
    const cutScript = (s: string) => s.split(`${advice}\n`).join("")
    const on = authorSystemPrompt("on", "on", "v2", [], "on")
    const off = authorSystemPrompt("on", "on", "v2", [], "off")
    expect(cutScript(cutSection(on, intentScript))).toBe(off)
    // 片段文件与 schema 内的插入源同一份
    expect(planSchemaSpec("on", "v2", "on")).toContain(intentScript)
  })

  // -07（2026-11-23）H3/H2：示例本身必须能过校验——悬空边与缺 `rules` 键都会硬错，
  // 模型把示例当合法形状照抄即失败。这里对 Example 1 做**结构解析**（不是文本模糊断言）：
  // 每个 intent 带 rules 键（可为 []），每条 next[].to 都在同一份示例里声明。
  it("Example 1 自洽：rules 键齐备 + 边闭合（H3/H2 回归）", () => {
    const frag = fragment("intent-script")
    const at = frag.indexOf("**Example 1")
    expect(at).toBeGreaterThan(0)
    const open = frag.indexOf("```jsonc", at)
    const close = frag.indexOf("```", open + "```jsonc".length)
    expect(open).toBeGreaterThan(at)
    expect(close).toBeGreaterThan(open)
    const block = frag.slice(open + "```jsonc".length, close)
    const parsed = JSON.parse(block) as {
      version: string
      intents: Array<{ id: string; rules?: unknown; next?: Array<{ to: string }> }>
    }
    expect(parsed.version).toBe("GamePlanV2")
    const ids = new Set(parsed.intents.map((i) => i.id))
    for (const intent of parsed.intents) {
      expect(intent.rules, `intent ${intent.id} must declare the required rules key`).toBeDefined()
      expect(Array.isArray(intent.rules), `intent ${intent.id} rules must be an array`).toBe(true)
      for (const edge of intent.next ?? []) {
        expect(ids.has(edge.to), `dangling edge ${intent.id} -> ${edge.to}`).toBe(true)
      }
    }
    // 该示例确实演示了「边指向另一个已声明意图」（不是把边删掉了）
    expect(parsed.intents.some((i) => (i.next ?? []).some((e) => e.to === "recharge_2203"))).toBe(true)
    expect(ids.has("recharge_2203")).toBe(true)
  })

  it("on 臂 sha 基线（重钉；见 SCRIPT_ON_BASELINE 注释）", () => {
    expect(sha16(authorSystemPrompt("on", "on", "v2", [], "on"))).toBe(SCRIPT_ON_BASELINE.author)
    expect(sha16(buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2", [], "on"))).toBe(SCRIPT_ON_BASELINE.authorHarness)
    expect(sha16(buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "on"))).toBe(SCRIPT_ON_BASELINE.authorCandidates)
    expect(sha16(authorSystemPrompt("off", "on", "v2", [], "on"))).toBe(SCRIPT_ON_BASELINE.authorCompressionOff)
    expect(sha16(reflectSystemPrompt("oracle", "on", "on", [], "on"))).toBe(SCRIPT_ON_BASELINE.reflectOracle)
    expect(sha16(reflectSystemPrompt("engine-only", "on", "on", [], "on"))).toBe(SCRIPT_ON_BASELINE.reflectEngineOnly)
    expect(sha16(reflectSystemPrompt("oracle", "off", "on", [], "on"))).toBe(SCRIPT_ON_BASELINE.reflectOracleCompressionOff)
    expect(sha16(reflectSystemPrompt("engine-only", "off", "on", [], "on"))).toBe(SCRIPT_ON_BASELINE.reflectEngineOnlyCompressionOff)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on", [], "on"))).toBe(SCRIPT_ON_BASELINE.patchOracleHarness)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "on"))).toBe(SCRIPT_ON_BASELINE.patchEngineOnlyHarness)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "off", "off", [], "on"))).toBe(SCRIPT_ON_BASELINE.patchOracleHarnessCompressionOff)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "off", "off", [], "on"))).toBe(SCRIPT_ON_BASELINE.patchEngineOnlyHarnessCompressionOff)
  })

  it("parseOptionSequencesMode：缺省 = off；显式 on/off 接受；非法值抛错（不静默兜底）", () => {
    expect(parseOptionSequencesMode(undefined)).toBe("off")
    expect(parseOptionSequencesMode("off")).toBe("off")
    expect(parseOptionSequencesMode("on")).toBe("on")
    expect(() => parseOptionSequencesMode("true")).toThrow(/--option-sequences 只接受 on\|off/)
    expect(() => parseOptionSequencesMode("")).toThrow()
    expect(() => parseOptionSequencesMode("ON")).toThrow()
  })

  it("authorSystemPromptFor 把 optionSequences 透传到各路径（旁档与实发提示词同源）", () => {
    const base = { candidates: undefined, turns: 1, moduleBudget: 12, perTurnModules: 4, compressionPrompt: "on", strategyForm: "v2" } as const
    expect(authorSystemPromptFor({ ...base, optionSequences: "on" })).toBe(authorSystemPrompt("on", "on", "v2", [], "on"))
    expect(authorSystemPromptFor({ ...base, optionSequences: "on", candidates: 3 }))
      .toBe(buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "on"))
    expect(authorSystemPromptFor({ ...base, optionSequences: "on", turns: 4 }))
      .toBe(buildAuthorSystemPrompt(true, { maxTurns: 4, moduleBudget: 12, perTurnModules: 4 }, "on", "on", "v2", [], "on"))
    // 缺省 = off（缺省参数不改变既有行为）
    expect(authorSystemPromptFor(base)).toBe(authorSystemPrompt("on", "on", "v2"))
  })

  it("新文案纯英文（prompt 英文纪律；三个片段文件与渲染结果都无中文）", () => {
    for (const name of ["intent-script", "intent-script-advice", "reflect-script-readout"]) {
      expect(/[\u4e00-\u9fff]/.test(fragment(name))).toBe(false)
    }
    const v2on = authorSystemPrompt("on", "on", "v2", [], "on")
    // ⑩ 是 plan-schema-spec 展开后的最后一段 ⇒ 从标题切到结尾即可（后面不再有 game-rules 等既有中文文案）
    const schemaOn = planSchemaSpec("on", "v2", "on")
    const start = schemaOn.indexOf("# Intent scripts (`script`)")
    expect(start).toBeGreaterThan(0)
    expect(/[\u4e00-\u9fff]/.test(schemaOn.slice(start))).toBe(false)
    // ⑪ 落在 Planning advice 列表里：单独取该片段文件与它在提示词里的那一段
    expect(/[\u4e00-\u9fff]/.test(v2on.slice(v2on.indexOf("**Keep the script"), v2on.indexOf("**Keep the script") + fragment("intent-script-advice").length))).toBe(false)
    // ⑫ 落在 reflect 的 Decision-point evidence 节内：从标题切到 `# Output format` 之前
    const oracleOn = reflectSystemPrompt("oracle", "on", "on", [], "on")
    const rStart = oracleOn.indexOf("## Script step readouts")
    const rEnd = oracleOn.indexOf("# Output format", rStart)
    expect(rStart).toBeGreaterThan(0)
    expect(rEnd).toBeGreaterThan(rStart)
    expect(/[\u4e00-\u9fff]/.test(oracleOn.slice(rStart, rEnd))).toBe(false)
    // ⑫ 不得给 engine-only 变体引入 oracle 字样（该变体的硬约束）
    const engineOnlyOn = reflectSystemPrompt("engine-only", "on", "on", [], "on")
    const eStart = engineOnlyOn.indexOf("## Script step readouts")
    expect(eStart).toBeGreaterThan(0)
    expect(/oracle/i.test(engineOnlyOn.slice(eStart))).toBe(false)
  })
})

describe("P3.5 reflect patch 协议：意图层 op 文案 + mesh claim 语法（REFLECT-side only）", () => {
  const sha16 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16)
  /** `--patch` 模式追加的协议章节独有锚点（新增两块 + 既有 op 表的意图层行 + opening 解冻行） */
  const PATCH_MARKERS = [
    "## Intent-layer op types (P3; GamePlanV2 trees only",
    "# Falsifiable claims (mesh)",
    "## Opening revisions: the `revise_opening` op",
    "`revise_opening`",
    // 波 2 翻转：旧锚点 "Static replay cannot see an opening change" 已被
    // "Static replay measures opening changes too"（与 `opening replay (...)` 行）取代
    "Static replay measures opening changes too",
    "opening replay (",
    "`revise_intent`",
    "`add_intent`",
    "`remove_intent`",
    "`revise_edge`",
    "intent:<intentId>:global:<priority>",
    "`intentRef`",
    "`inEdges`",
    "authorAttemptedMesh",
    "unparsable",
    "edge:<from>-><to>[@<priority>]",
    "verdicts.maxActions",
    "rules.previewFiltered",
    "fireRateNa",
  ] as const
  /**
   * `--patch` 模式的 reflect 系统提示词 sha256 前 16 hex（P3.5 新钉：新增
   * harness-patch-reflect.md 的 claim 语法块与四个意图层 op 文档）。
   * 重钉历史：P3.5 首次钉定（工具 `.tmp/p35-sha.mts`，该临时脚本已不在工作树 ⇒
   * 不可复核，2026-09-18 起改用 OFF_BASELINE 注释末尾「复核命令」段 ②）；
   * 2026-09-18 重钉（第四次）：基座 `plan-schema-spec.md:6` 的 turn 作用域措辞变更
   * （`--patch` 两变体都拼基座 ⇒ 四值全动；`off/off` 两值只随基座动）。
   *
   * ⚠️ 本轮（2026-09-18）的 14 条基线变化**不是** patch 文案造成的：新增文案只存在于
   * `--patch` 模式追加的协议章节（`buildReflectSystemPrompt(agentic=true, patch=true)`），
   * patch 隔离本身仍由本 describe 的「隔离」用例钉住（不带 --patch 的 reflect / author
   * 臂不含任何 PATCH_MARKERS）。
   *
   * 2026-09-18 重钉（第六次 = 收尾波 3b）：四值再动——基座 `plan-schema-spec.md:16` 的
   * `opp.threat` 两处最小改 + 两个 reflect 变体的 fullDigest legend 的 `<engine-pick>`
   * 说明（`off/off` 两值只随基座与 legend 动，rule-economy / sequence-fields 不拼）。
   */
  // 2026-10-09 重钉（L1-9 骰预算批）：oracleHarness a3a5c757b9996f63 → 22655477dba3dc54 /
  //   engineOnlyHarness 3c3172f70445a3e9 → 1afaccfa74f5ea8f / oracleHarnessCompressionOff 3ca5df0364249bdd → de514c1bed40401e /
  //   engineOnlyHarnessCompressionOff 66c40bba1cc10f76 → e910f1db85dd0e09（四值全动：基座 budget 段 + 序列 on 通道）
  // L1-4-2（2026-10-09）：四值全动（两个 reflect 模板是 patch 与非 patch 的共同基座）。
  // 2026-10-27 重钉（D2 opening 求值口径修正批 = 两层 portfolio 的提示词对齐）：
  //   改动只在 harness-patch-reflect.md:208 的 portfolio 段——`revise_opening` 的 D2 括号由
  //   「opening 属于路由到的 Single 层」改为「opening 逐层求值：先 Single，Single 未覆盖的
  //   决策落 General，故 General 的 opening 也需按 layer:general 修订」（执行期自 2026-10-26
  //   起已是此语义，旧文案会让模型只修 Single 的开局）。patch 章节进两个变体 × 压缩 on/off
  //   ⇒ 四值全动：1a39b4b1933aa204 → 84ac3c7cfa578ac9 / bfc1f975bbca921a → b9c6b3d2df3f043f /
  //   3a8c8c4e4e3f1471 → 4a097e00a1688d81 / 4c00ca8794279f9a → 20afaa64ffbbac39。
  //   非 patch 的 10 条 sha 零变化（OFF / ON / V2 都不拼 patch 章节；本文件末尾隔离用例机检）。
  // 2026-11-04 重钉（P1-7 = 复合提交的原子提交批）：四值再动（改动全在 harness-patch-reflect.md
  //   的 "## Atomic commit: the atomicSet key" 一节：整组一次落地 / planId 服务端重算 /
  //   整包 candidatePlan 绑定 / 128 op 上限；非 patch 的 10 条 sha 零变化，本文件末尾隔离用例机检。
  //   旧 → 新：9251d132fd1bd2cf → 15e959d6bc367897 / f731fb6caee4e88b → 1126aa3f0ebd26bf /
  //   ae64548310f5b932 → 17d6e90c1bc89143 / 3edf65067beaec09 → 778625c10a102eb5。
  const PATCH_BASELINE = {
    // 2026-09-19 重钉（第五次 =「费用修正传递链路」批次）：7ee163b109c5ff49 → 4c42d19ec97c97dc
    // （基座 Cost assertions 行 + rule-economy.md 费用口径；patch 章节本身未动）
        // 2026-09-18 重钉（第六次）：4c42d19ec97c97dc → e77de03bb1ab8299（基座 threat 行 + legend（patch 章节本身未动））
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：e77de03bb1ab8299 → bef4e67221b59e2a（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
    // 2026-09-20 重钉（第八次 = patch 协议可修性批次：H4 意图层版本门控 / H10 precheck 不污染入参 / M5 position 预检 / N4 闭集与注释 / N6 未知键报错 / 协议文档与代码对齐）：
    //   bef4e67221b59e2a → 6c8602faadd64764（改动全在 harness-patch-reflect.md 的 op 表与 bullet 段，基座未动）
    // 2026-09-21 重钉（第九次 = opening 解冻批，B 线实验：patch 协议可表达开局路线级反事实）：
    //   6c8602faadd64764 → e4e0996b36092fbb（同上，改动全在 harness-patch-reflect.md：
    //   ① op 表新增 revise_opening 行；② 新增 "## Opening revisions" 一节（整节替换语义 /
    //   与全量稿同一份 validate / 静态回放不度量 opening 的口径 / claim 语法无 opening 指标）；
    //   ③ 授权边界行去掉 opening、ruleRef 行与 "A patch op can only rewrite…" 行改写；
    //   ④ switch_route 段首句改写；⑤ portfolio 段加 revise_opening 的 layer 纪律与示例。
    //   非 patch 的 10 条 sha 本轮**零变化**（patch 文案完全隔离在 --patch 追加章节内，本文件
    //   末尾的隔离用例机检）——语义由 plan-patch.test.ts 的 revise_opening describe 机检。）
    // 2026-09-21 重钉（第十次 = patch 协议修复批第一波，双闸门实测）：
    //   e4e0996b36092fbb → 789135b0c86b6156（引擎 oracle 臂）——改动全在 harness-patch-reflect.md：
    //   ① 件① `add` 行 + 新增「scope 是裸 phaseId、`phase:` 前缀属于 ruleRef」bullet
    //      （实测 output/laixiao-vs-shuizao-20260921/probe3：模型写 scope:"phase:early_game" 两轮被拒）；
    //   ② 件② claim 段改写——"Write a claim only where this grammar has a metric" + 一正一反两个示例
    //      + 同义词/比较词边界（实测 17/17 + 4/4 条 rule 级 claim 全 unparsable）；
    //      旧行 "Every op's claim … must be one claim string" 删除（zeroIntent 树上无解）。
    //   非 patch 的 10 条 sha 再次零变化（隔离用例机检；code/schema 侧改动 = plan-patch.ts 的
    //   addScopeIssue、mesh-claims.ts 的同义词与 claim issue 回注，均不进 prompt）。
    // 2026-09-21 重钉（第十一次 = opening 语料域扩展批，波 2）：
    //   789135b0c86b6156 → 11ef893e98a746c1 / fded61f8e322d795 → 96cbbe1e7a30d192 /
    //   cd5e85271b9d7170 → 63899826a88e3d6d / 7a968d1b16f0bd61 → 015f6fd4bc4761f3。
    //   改动仍全在 harness-patch-reflect.md 的 "## Opening revisions" 节（**两句话翻转**）：
    //   ①「Static replay **cannot see** an opening change … no-op replay diff 属预期」改为
    //      「Static replay **measures** opening changes too」——回放语料已收 opening 决策点、
    //      每次合并回注 `opening replay (...)` 行，并写明三分读法（可核验的 no-op /
    //      not measurable / 变更样例）；
    //   ② claim 纪律句改为「无 opening 指标，回放 diff 即反馈」（仍不写 claim，理由 = 求值面不同）；
    //      claim 段里 `revise_opening` 的括号说明同步指向回放行。
    //   非 patch 的 10 条 sha **零变化**（隔离用例机检）。
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：1ce1f17026c0c249 → 37cb6d120f674892（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：37cb6d120f674892 → 082dbb4405b170d7（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：082dbb4405b170d7 → 23368ef52c649d75（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：23368ef52c649d75 → e6e9203210a148e6（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-05 重钉（L1-3/L1-5 K1b「声明式价值表 + 加权 tie-break」）：e6e9203210a148e6 → 2bc8f43448ee974a（基座 plan-schema-spec.md 的 `then` 内联 schema 补 `scoreWeights` 键 + 新增 `scoreWeights` / `values` 两条 bullet ⇒ 三档旗标态都拼基座）
// 2026-10-09 重钉（L1-10 整局计数批）：2bc8f43448ee974a → d490b6a4e34d8be4（reflect patch 臂的序列 on 通道；另两条 `*HarnessCompressionOff` = 序列 **off** ⇒ 逐字节不变）
// 2026-10-09 重钉（L1-6 调和可达性字段批）：d490b6a4e34d8be4 → a3a5c757b9996f63 /
//   855b4d312871a3ce → 3c3172f70445a3e9（同上，patch 臂的序列 on 通道）；另两条
//   `*HarnessCompressionOff` = 序列 off ⇒ 逐字节不变 = 3ca5df0364249bdd / 66c40bba1cc10f76
// 2026-10-09 重钉（L1-4② claim 结果指标批收尾）：bad26e26f78ddf02 → bcd9df3f1efecf5c（harness-patch-reflect.md 纪律句补 plan.winRate/plan.avgRounds deferred 例外）
// 2026-10-11 重钉（**本批 = 修复批②：顶层段 patch op（revise_budget / revise_values）+
//   verdict/op 两层 claim 纪律统一 +「顶层段 = 强度预测的挂点」**）：四值全动——断点 =
//   harness-patch-reflect.md（op 表两行 + 两个新节 + 纪律句）**加**两个 reflect 模板与
//   两个 harness-protocol（mandatory ↔ omit 矛盾的统一口径），patch 臂两者都拼。
//   旧 → 新：b354538b28fd7f49 → 5e4d1b7dea2d5338 / 79a0c55422f40143 → 70e2ed125da5295d /
//   61548367e349cfa8 → ed00a7b5ed6902b9 / f7384071d37bebd3 → 6b9e350e4a519ab1。
// 2026-12-02 重钉（止血零命中误删 + revise 清空 sets/setsTurn 批）：
//   07f72f683d8ffc86 → 0c84454720c91695 / 2776412145516a85 → 317da2a7725649db /
//   a0c391aa2ded487d → 7ac349b334695955 / 1c7789bc796422ae → 53c508f62066ed1c。
oracleHarness: "0c84454720c91695",
    // 9b927e4abb8f6e7b → b976ebfb9d08fac2
        // 2026-09-18 重钉（第六次）：b976ebfb9d08fac2 → 1cd29f34e9e6a6e4（同上）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：1cd29f34e9e6a6e4 → 77dbc08766aebd40（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
    // 2026-09-20 重钉（第八次 = patch 协议可修性批次）：77dbc08766aebd40 → a2e8f5c80187b5fb（同上，协议章节文案）
    // 2026-09-21 重钉（第九次 = opening 解冻批）：a2e8f5c80187b5fb → c1b91630ed2c6c4b（同上）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：cfc96ba8365e8f96 → 4c9061b509fea36e（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：4c9061b509fea36e → 44ad474d0a7a44dd（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：44ad474d0a7a44dd → 1f66a43cab092649（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：1f66a43cab092649 → 951673fb1bd54011（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-09 重钉（L1-10 整局计数批）：839c60e988be4e00 → 855b4d312871a3ce（同上）
// 2026-10-09 重钉（L1-4② 批收尾，同上）：4db56045bf22f99b → fc022bb6029696f4
// 2026-10-11 重钉（本批 = 修复批②，同上）：fc022bb6029696f4 → 70e2ed125da5295d
engineOnlyHarness: "317da2a7725649db",
    // b2a181e86ec0a113 → ff17d78752cbf631（压缩 off + 序列 off ⇒ 只随基座新增行动）
        // 2026-09-18 重钉（第六次）：ff17d78752cbf631 → b01d89ce6fd22b7d（基座 threat 行 + legend（rule-economy / sequence-fields 不拼））
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：b01d89ce6fd22b7d → a8e3e72e94ead7f7（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
    // 2026-09-20 重钉（第八次 = patch 协议可修性批次）：a8e3e72e94ead7f7 → cec2d896d85431ee（压缩 off 仍拼 patch 协议章节 ⇒ 与 on 臂同源变动）
    // 2026-09-21 重钉（第九次 = opening 解冻批）：cec2d896d85431ee → 06dbd67c35d02744（同上）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：d87e8f8a8115413f → f248f14ca0aee2a8（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：f248f14ca0aee2a8 → 4253c66f0fffef3f（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：4253c66f0fffef3f → a333d0f0800373e4（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：a333d0f0800373e4 → 1efcebcf72074f2e（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-09 重钉（L1-4② 批收尾，同上）：948feccb06ae9e58 → ae6df589b4eb17a4
// 2026-10-11 重钉（本批 = 修复批②，同上）：ae6df589b4eb17a4 → ed00a7b5ed6902b9
oracleHarnessCompressionOff: "7ac349b334695955",
    // a8d0b9dcf7a2d3c1 → 3aa502eb2908004e（同上）
        // 2026-09-18 重钉（第六次）：3aa502eb2908004e → 08a93c399d5587d7（同上）
    // 2026-09-20 重钉（第七次 = P2-8/P2-9 机制传递审计）：08a93c399d5587d7 → 4828ce8436880075（基座新增 mulligan when / 中层 switchHands 隔离 / selectCard 三段）
    // 2026-09-20 重钉（第八次 = patch 协议可修性批次）：4828ce8436880075 → faf74fa5e8b3a4b6（同上，协议章节文案）
    // 2026-09-21 重钉（第九次 = opening 解冻批）：faf74fa5e8b3a4b6 → f29970c9f2bd489d（同上）
// 2026-10-04 重钉（opp.estimate.* 进恒定注入闭集批次）：5dbaa8bf42f6ca28 → e0b35932df716e8b（基座 plan-schema-spec.md 字段清单新增 opp.estimate.* 一行）
// 2026-10-04 晚 ②批：opp.estimate worked example 入闭集：e0b35932df716e8b → 69155e48d0aa2695（基座 estimate 条目紧邻新增 blind-spot 处方 + 最小范例）
// 2026-10-04 晚 ③批：L461 收窄 + estimate 反例条款：69155e48d0aa2695 → adfbb9963a413551（基座 L15 加反例句 + author-system/harness-protocol 的 General 层限定）
// 2026-10-04 晚 ④批：estimate 肯定式要求 + 手牌级适用性澄清：adfbb9963a413551 → f0360e5ad5b25047（基座 L15 追加肯定式配额要求与适用性澄清）
// 2026-10-09 重钉（L1-4② 批收尾，同上）：c18f11d908db1a3c → 0392c6d25e0ee2de
// 2026-10-11 重钉（本批 = 修复批②，同上）：0392c6d25e0ee2de → 6b9e350e4a519ab1
engineOnlyHarnessCompressionOff: "53c508f62066ed1c",
  } as const

  it("新文案齐备：两块 + 意图层 op 行都在 --patch 模式（两变体）出现", () => {
    for (const evidence of ["oracle", "engine-only"] as const) {
      const p = buildReflectSystemPrompt(true, PROTOCOL, true, evidence)
      for (const m of PATCH_MARKERS) expect(p).toContain(m)
      // 4 个 op 的键形状（verbatim 自 plan-patch.ts 的 OP_KEYS）
      expect(p).toContain("`kind` / `label` / `entry_when` / `entry_priority` / `horizon` / `success_when` / `fail_when` / `interrupt_when`")
      expect(p).toContain('{"op":"revise_intent","intentRef":"survive_round"')
      expect(p).toContain('{"op":"add_intent","intent":{"id":"pivot_burst","entry_priority":1400')
      expect(p).toContain('{"op":"remove_intent","intentRef":"dead_intent","inEdges":"remove"')
      expect(p).toContain('{"op":"revise_edge","from":"overload_1404","edge":{"to":"burst_window","priority":100}')
      // 守卫三条（闭合性 / 入边处理 / priority 唯一）都在
      expect(p).toContain("edge closure")
      expect(p).toContain("still has inbound edges is rejected unless you pass")
      expect(p).toContain("cannot share a `priority`")
      // 语言/形态纪律：claim 只在语法有指标时写；rule 级预测进 reason 并**省略** claim
      // （2026-09-21 第十次：旧文案「Every op's claim must be one claim string」在
      // zeroIntent 树上无解，实测 17/17 条 rule 级预测写成句子 ⇒ 全落 unparsable）
      expect(p).toContain("**Write a claim only where this grammar has a metric.**")
      expect(p).toContain("omit `falsifiableClaim` from the op")
      expect(p).toContain("returned to you as a claim issue")
      // 一正一反两个示例都在（反例 = 实测形态的 rule 级句子 claim）
      expect(p).toContain('"falsifiableClaim":"global:6 perRuleHits should turn positive while coverage stays >= 87%"')
      expect(p).toContain("The same op written correctly")
      // metric 同义词放宽的边界（有数值语义的词收，比较词不收）
      expect(p).toContain("tolerates the digest synonyms for the intent-local rule readouts")
      expect(p).toContain("`intent:A hits more` carry no number and stay `unparsable`")
      // 件①：scope = 裸 phaseId（ruleRef 才带 `phase:` 前缀）
      expect(p).toContain("**`scope` vs `ruleRef` forms differ by the `phase:` prefix**")
      expect(p).toContain('or a **bare phaseId** (`"early_game"` — **not** `"phase:early_game"`')
    }
  })

  it("隔离：不带 --patch 的 reflect 提示词（one-shot 与 harness）不含新增锚点", () => {
    for (const p of [
      reflectSystemPrompt("oracle", "on", "on"),
      reflectSystemPrompt("engine-only", "on", "on"),
      buildReflectSystemPrompt(true, PROTOCOL, false, "oracle"),
      buildReflectSystemPrompt(true, PROTOCOL, false, "engine-only"),
      buildReflectSystemPrompt(false, undefined, false, "engine-only"),
    ]) {
      for (const m of PATCH_MARKERS) expect(p).not.toContain(m)
    }
    // author 侧不受影响（新增文案是 reflect --patch 专属）
    for (const p of [authorSystemPrompt("on", "on"), authorSystemPrompt("on", "on", "v2"), buildAuthorSystemPrompt(true, PROTOCOL, "on", "on")]) {
      expect(p).not.toContain("# Falsifiable claims (mesh)")
      expect(p).not.toContain("## Intent-layer op types")
    }
  })

  it("opening 文案：三节封闭集合 / 整节替换语义 / 与全量稿同一份 validate / 回放**度量** opening（三分读法）/ 仍不写 claim", () => {
    for (const evidence of ["oracle", "engine-only"] as const) {
      const p = buildReflectSystemPrompt(true, PROTOCOL, true, evidence)
      // ① 三节 + 整节替换 + null 清空（与 plan-patch.ts 的 OPENING_SECTIONS / entries 语义同源）
      expect(p).toContain('`section` (`"chooseActive"` / `"mulligan"` / `"reroll"`)')
      expect(p).toContain("`entries` is the section **in full**")
      expect(p).toContain("`null` clears the section")
      // ② 权威口径 = 同一份 validate + lint（唯一来源不是 patch 层）
      expect(p).toContain("checked by the **same** `validateGamePlan` + lint pass")
      // ③ 波 2 翻转：静态回放**度量** opening（语料收 opening 决策点 + 回注 opening replay 行）
      expect(p).toContain("Static replay measures opening changes too")
      expect(p).toContain("the replay corpus carries the historical opening decision points")
      expect(p).toContain("`opening replay (...)` line")
      // 三分读法必须都在（changed 0/N = 可核验 no-op；not measurable ≠ 无变化；样例形态）
      expect(p).toContain("no-op opening diff")
      expect(p).toContain("Never read `not measurable` as \"no change\"")
      expect(p).toContain("opening decision changes: game-0003:seq1 chooseActive 1305 → 1206")
      // 旧口径句必须消失（不能再有「回放看不见 opening」的说法）
      expect(p).not.toContain("Static replay cannot see an opening change")
      expect(p).not.toContain("the replay corpus is built from `action` decision points only")
      expect(p).not.toContain("no-op replay diff")
      // ④ 仍不写 claim（理由改成「回放 diff 即该 op 的机械反馈」）
      expect(p).toContain("leave `falsifiableClaim` **out** on `revise_opening`")
      expect(p).toContain("the opening replay diff is this op's mechanical feedback")
      // ⑤ ruleRef opening:0 不是 revise/remove 目标（与 plan-patch 的专用报错同口径）
      expect(p).toContain("The opening anchor `opening:0` is **not** accepted here")
      // ⑥ 授权边界改写：opening 已解冻，其余系统字段仍冻结
      expect(p).toContain("(`opening` **is** expressible through its own op")
      expect(p).toContain("`context` / `author` / `planId` / `parentPlanId` are not expressible in ops")
      expect(p).not.toContain("`parentPlanId` / `opening` are not expressible")
      // ⑦ 段落纯英文（中文只允许出现在其它章节，不在本段）
      const start = p.indexOf("## Opening revisions")
      const end = p.indexOf("## Intent-layer op types", start)
      expect(start).toBeGreaterThan(0)
      expect(end).toBeGreaterThan(start)
      expect(/[\u4e00-\u9fff]/.test(p.slice(start, end))).toBe(false)
    }
  })

  it("顶层段 op 文案 + 两层 claim 纪律统一（2026-10-11 修复批②：revise_budget / revise_values）", () => {
    for (const evidence of ["oracle", "engine-only"] as const) {
      const p = buildReflectSystemPrompt(true, PROTOCOL, true, evidence)
      // ① op 表两行（键形状 verbatim 自 plan-patch.ts 的 OP_KEYS 与语义）
      expect(p).toContain("| `revise_budget` |")
      expect(p).toContain("| `revise_values` |")
      expect(p).toContain("`perTurn` (the **whole** new `budget.perTurn` table, or `null` to **remove the `budget` section**)")
      expect(p).toContain("`values` (the **whole** new value table, or `null` to remove the `values` section)")
      // ② 整段替换 / null 删段 / 空数组指路 null / 同一份 validate（与 plan-patch 的 parse+apply 同源）
      expect(p).toContain("## Plan-level sections: the `revise_budget` / `revise_values` ops")
      expect(p).toContain("`perTurn: null` **removes the `budget` section entirely**")
      expect(p).toContain("An **empty array is rejected**")
      expect(p).toContain("judged by the **same** `validateGamePlan` + lint pass a full draft goes through")
      expect(p).toContain("no rule op can loosen, retune or delete a top-level quota")
      // ③ 两层 claim 纪律（本批的核心口径）：op 级「有指标才写」不变；verdict 层强度预测挂到承载修订的 op
      expect(p).toContain("## Where a claim goes: the verdict layer vs the op layer")
      expect(p).toContain('"falsifiableClaim":"plan.winRate >= 5"')
      expect(p).toContain("a strength prediction that exists only in `ruleVerdicts` is never settled")
      expect(p).toContain("**Omission is legal and is not a protocol error**")
      expect(p).toContain("**`revise_budget` / `revise_values` are the exception to that exception**")
      // ④ 旧矛盾句一律消失（verdict 层 mandatory vs op 层 omit 两侧硬要求已被统一口径取代）
      expect(p).not.toContain("remains mandatory")
      expect(p).not.toContain("and falsifiableClaim remains mandatory")
      // ⑤ 段落纯英文（中文只在 console / 其它章节）
      const start = p.indexOf("## Plan-level sections")
      const end = p.indexOf("## Intent-layer op types", start)
      expect(start).toBeGreaterThan(0)
      expect(end).toBeGreaterThan(start)
      expect(/[\u4e00-\u9fff]/.test(p.slice(start, end))).toBe(false)
    }
    // ⑥ 隔离与同步：op 文档两节只在 --patch 臂；两个 reflect 模板（one-shot 臂也拼）则已按统一口径
    // **点名** `revise_budget` / `revise_values` 作为强度预测的挂点（这正是本批要消除的矛盾另一端）。
    for (const p of [
      reflectSystemPrompt("oracle", "on", "on"),
      reflectSystemPrompt("engine-only", "on", "on"),
      buildReflectSystemPrompt(true, PROTOCOL, false, "oracle"),
      buildReflectSystemPrompt(false, undefined, false, "engine-only"),
    ]) {
      expect(p).not.toContain("## Plan-level sections")
      expect(p).not.toContain("## Where a claim goes")
      expect(p).not.toContain("remains mandatory")
      expect(p).toContain("revise_budget")
    }
    for (const p of [
      reflectSystemPrompt("oracle", "on", "on"),
      reflectSystemPrompt("engine-only", "on", "on"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "oracle"),
      buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only"),
    ]) {
      // verdict 层口径：有指标才写 / 强度预测挂 op / 写不出进 justification 并省略（两侧同文）
      expect(p).toContain("omission is legal, prose is not")
      expect(p).toContain("attach the claim to the op that carries that revision")
    }
  })

  it("新文案纯英文；engine-only 变体仍无 oracle 字样（变体硬约束）", () => {
    const engineOnly = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only")
    const start = engineOnly.indexOf("## Intent-layer op types")
    const end = engineOnly.indexOf("## Authorization boundary", start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    expect(/[\u4e00-\u9fff]/.test(engineOnly.slice(start, end))).toBe(false)
    const claimsStart = engineOnly.indexOf("# Falsifiable claims (mesh)")
    const claimsEnd = engineOnly.indexOf("## Authorization boundary", claimsStart)
    expect(claimsStart).toBeGreaterThan(0)
    expect(claimsEnd).toBeGreaterThan(claimsStart)
    expect(/[\u4e00-\u9fff]/.test(engineOnly.slice(claimsStart, claimsEnd))).toBe(false)
    expect(engineOnly).not.toMatch(/oracle/i)
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle")).toMatch(/oracle/i)
  })

  it("claim 语法 examples **逐条过真求值器**为 strict 形态（prompt 引代码，不是代码引 prompt）", () => {
    const claims = [
      "intent:burst_window entries >= 1",
      "edge:overload_1404->burst_window@100 fireRate > 0",
      "unreachableEdges == 0",
      "authorAttemptedMesh == true",
      "intent:survive_round entries >= 6",
      "intents >= 4",
      "orphanIntents == 0",
      "intent:survive_round rules.thenMiss <= 70",
    ]
    for (const c of claims) {
      const r = evaluateMeshClaim(c, [])
      // 无证据上下文 ⇒ 状态必然是 no-target，但匹配形态必须是 strict（语法逐字命中）
      expect([c, r.matched, r.status]).toEqual([c, "strict", "no-target"])
    }
    // 对照：自由文本（P3 实测的 13/14 形态）在严格语法之外（最多靠抽取腿抢救片段）
    const prose = "删除后静态回放不新增 fallback 点，覆盖率不下降"
    expect(evaluateMeshClaim(prose, []).matched).toBe("none")
    expect(evaluateMeshClaim(prose, []).status).toBe("unparsable")
    // L1-4 解决方案 2（2026-10-09）：结果指标族同样是**严格语法**，但无配对读数时落
    // `deferred`（不是 no-target：读数面存在、只是还没产生；也不是 miss：没有结论）
    for (const c of ["plan.winRate >= 3", "plan.avgRounds <= -0.5"]) {
      const r = evaluateMeshClaim(c, [])
      expect([c, r.matched, r.granularity]).toEqual([c, "strict", "result"])
      expect(r.status, c).toBe("deferred")
    }
  })

  it("L1-4-2 文案：两个 reflect 模板都给出结果指标范例 + 「配对闸求值、非即时」纪律句（engine-only 仍无 oracle）", () => {
    for (const evidence of ["oracle", "engine-only"] as const) {
      const p = reflectSystemPrompt(evidence, "on", "on")
      expect(p).toContain("plan.winRate >= 3")
      expect(p).toContain("plan.avgRounds <= -0.5")
      // 纪律句：deferred 登记 + 配对闸（N≥20）后结算，且警告不得改写成散文
      expect(p).toContain("`deferred`")
      expect(p).toContain("N≥20")
      // 新文案纯英文（取范例附近的窗口）
      const at = p.indexOf("plan.winRate >= 3")
      expect(at).toBeGreaterThan(-1)
      expect(/[\u4e00-\u9fff]/.test(p.slice(at, at + 600))).toBe(false)
      // patch 臂同源（模板级文案，`--patch` 不遮蔽）
      expect(buildReflectSystemPrompt(true, PROTOCOL, true, evidence, "on", "on")).toContain("plan.winRate >= 3")
    }
    // engine-only 变体硬约束：不得引入 oracle 字样
    expect(reflectSystemPrompt("engine-only", "on", "on")).not.toMatch(/oracle/i)
  })

  it("sha 基线（PATCH 四值 + 与无 patch 臂的逐字节交叉钉住；见 PATCH_BASELINE 注释）", () => {
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on"))).toBe(PATCH_BASELINE.oracleHarness)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on"))).toBe(PATCH_BASELINE.engineOnlyHarness)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "off", "off"))).toBe(PATCH_BASELINE.oracleHarnessCompressionOff)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "off", "off"))).toBe(PATCH_BASELINE.engineOnlyHarnessCompressionOff)
    // 不带 --patch 的 reflect 两条与 reflectSystemPrompt 主档**逐字一致**（patch 文案完全隔离
    // 在 patch 章节内）；2026-09-19 随基座 Cost assertions 行 + rule-economy 费用口径一并重钉；
    // 2026-09-18 第六次重钉（收尾波 3b）随基座 threat 行 + 两变体 legend 的 engine-pick 再钉；
    // 2026-09-20 第七次重钉（P2-8/P2-9）只随基座三段（mulligan when / 中层隔离 / selectCard）
    // 2026-10-11 重钉（本批 = 修复批②）：4 条 reflect 值随模板级 claim 纪律句再动，author 六值不动
    // 2026-12-02 重钉（止血零命中误删）：4 条 reflect 值随 zero-hit 豁免同步更新
    expect(sha16(reflectSystemPrompt("oracle", "on", "on"))).toBe("2e8962f63f2fb2da")
    expect(sha16(reflectSystemPrompt("engine-only", "on", "on"))).toBe("dfd8437f6a1db256")
    expect(sha16(reflectSystemPrompt("oracle", "off", "off"))).toBe("b8e975e501987303")
    expect(sha16(reflectSystemPrompt("engine-only", "off", "off"))).toBe("9dc8014cb9d51f22")
    // author 臂（v1 + v2）与 ON_BASELINE / V2_BASELINE 同源（同一批重钉，2026-09-21 fast/slow 口径债批；
    // 2026-10-04 opp.estimate.* 进恒定注入闭集批次：上方 10 值同步换新；
    // 2026-10-04 晚 ②批（worked example 入闭集）：10 值再次同步换新；
    // 2026-10-04 晚 ③批（L461 收窄 + estimate 反例条款）：10 值第三次同步换新；
    // 2026-10-04 晚 ④批（estimate 肯定式要求 + 手牌级适用性澄清）：10 值第四次同步换新）
    expect(sha16(authorSystemPrompt("on", "on"))).toBe("6c459c6eb30c33fb")
    expect(sha16(authorSystemPrompt("off", "off"))).toBe("e3c124221e62db77")
    expect(sha16(authorSystemPrompt("on", "on", "v2"))).toBe("a6d6acb1ec9af4b2")
    expect(sha16(buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2"))).toBe("a1df8d476defd8a0")
    // 2026-11-11 t5 受限 prompt 修复批：678baf312144adee → d708d2167aba3919
    expect(sha16(buildCandidatesSystemPrompt(3, "on", "on", "v2"))).toBe("2ffc6b7204ad0646")
    expect(sha16(authorSystemPrompt("off", "on", "v2"))).toBe("daf8051ca4568bc3")
  })
})

/**
 * decision-discipline 条款集：解析语义 + **可复现的拼装基线**。
 *
 * 背景：这套条款由 `decision-discipline.md` 拆分而来，但**拆分前的文件从未进 git、已被删除**，
 * 因此"拼接还原原 sha"的历史断言**不可复核**（2026-09-17 复核结论：现有片段在任何拼接/换行
 * 约定下都得不到那个 sha）。改为钉**当前可复现**的两件事：
 *   ① 拼装 ≡ 磁盘片段（intro + canonical 序 + `\n\n` + 各片段去尾换行）；
 *   ② 条款集与 bundle 的 sha16 基线（片段被改动即测试红）。
 *
 * ⚠️ 2026-09-19 第八次重钉（仅本 describe；上游 14 条系统提示词基线不动）：新增第 7 条 `cf`
 * （反事实推断纪律 = facility-ab-20260918 审计的失效模式），**追加到 `DECISION_CLAUSE_ORDER`
 * 末尾、不进 `BUNDLE_CLAUSES`** ⇒ ① 全 7 条的 sha16/len 换新值、逐条款表加 `cf` 行；
 * ② **`on`（旧 5 条）的 sha16 与 len 保持不变是本批验收点**（"全 7 条变长 / `on` 不变"
 * 两条断言并列即为机械证据：`on` 展开仍严格等于旧 5 条拼装）；③ 前 6 条逐条款 sha **逐字未变**
 * （既有片段文件零改动）。`cf` 的作者片段文件名**不带** `decision-discipline.` 前缀 ⇒ 拼名
 * 恒等式改用显式文件名表 `FRAGMENT_FILE`（新条款漏登记即类型报错）。
 */
describe("decision-discipline 条款集（可复现基线；替代不可复核的历史 sha）", () => {
  const sha16 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16)
  const fragment = (name: string) =>
    readFileSync(fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url)), "utf-8").replace(/\r\n/g, "\n").replace(/\n$/, "") // 行尾归一：与 plan-prompts.ts 的 loadPrompt 同口径（工作树里部分片段文件是 CRLF）
  const AUTHOR_CLAUSES = ["endchk", "idem", "candsem", "econ", "layers"] as const
  /** 条款 id → 片段文件名（cf 的文件名为 `decision-cf`，不能用 `decision-discipline.<id>` 拼） */
  const FRAGMENT_FILE: Record<(typeof DECISION_CLAUSE_ORDER)[number], string> = {
    endchk: "decision-discipline.endchk",
    idem: "decision-discipline.idem",
    candsem: "decision-discipline.candsem",
    econ: "decision-discipline.econ",
    layers: "decision-discipline.layers",
    phases: "decision-discipline.phases",
    cf: "decision-cf",
  }

  it("解析：off → 空集；on → 5 条 bundle（不含 phases/cf）；子集按 canonical 序归位", () => {
    expect(parseDecisionClauses(undefined)).toEqual([])
    expect(parseDecisionClauses("off")).toEqual([])
    expect(parseDecisionClauses("on")).toEqual([...AUTHOR_CLAUSES])
    expect(parseDecisionClauses("on")).not.toContain("phases")
    expect(parseDecisionClauses("on")).not.toContain("cf")
    expect(parseDecisionClauses("layers,econ")).toEqual(["econ", "layers"])
    expect(parseDecisionClauses("phases")).toEqual(["phases"])
    // cf 在 canonical 序末尾 ⇒ 子集写法按序归位（书写顺序无关）
    expect(parseDecisionClauses("cf")).toEqual(["cf"])
    expect(parseDecisionClauses("cf,endchk")).toEqual(["endchk", "cf"])
    expect(() => parseDecisionClauses("bogus")).toThrow(/未知条款/)
    expect(() => parseDecisionClauses(",")).toThrow(/条款列表为空/)
  })

  it("拼装 ≡ 磁盘片段：intro 打头 + canonical 序 + 段间空行（空集 = 空串 = off）", () => {
    expect(composeDecisionDiscipline([])).toBe("")
    const expected = [fragment("decision-discipline.intro"), ...DECISION_CLAUSE_ORDER.map((c) => fragment(FRAGMENT_FILE[c]))].join("\n\n")
    expect(composeDecisionDiscipline([...DECISION_CLAUSE_ORDER])).toBe(expected)
    // on = bundle 5 条（intro + 5 段），phases / cf 不在其中 ⇒ 必须是 expected 的严格前缀
    const on = composeDecisionDiscipline(parseDecisionClauses("on"))
    expect(expected.startsWith(on)).toBe(true)
    expect(on).not.toContain(fragment("decision-discipline.phases"))
    expect(on).not.toContain(fragment("decision-cf"))
    // cf 片段确实被登记进 canonical 拼装（漏接线时 expected 少一段，上面两条恒等式会报红）
    expect(expected).toContain(fragment("decision-cf"))
  })

  it("片段 sha16 基线（逐条钉住；片段被编辑即此处报红，须重钉并记录原因）", () => {
    // 2026-09-17 首次钉定：由 tools/prompt-shas.ts 打印
    // （output/decision-discipline-markers-ab-20260917/tools/prompt-shas.ts）
    // 前 6 行 2026-09-19 复核：**逐字未变**（既有片段文件零改动）
    expect(sha16(composeDecisionDiscipline(["endchk"]))).toBe("6b82251fc1097bdd")
    expect(sha16(composeDecisionDiscipline(["idem"]))).toBe("2ad8e48701eddb0f")
    expect(sha16(composeDecisionDiscipline(["candsem"]))).toBe("79264d25492e2a85")
    expect(sha16(composeDecisionDiscipline(["econ"]))).toBe("02909acaf1b10895")
    expect(sha16(composeDecisionDiscipline(["layers"]))).toBe("8f7168b25ed1b34a")
    expect(sha16(composeDecisionDiscipline(["phases"]))).toBe("78ee9ad32a467691")
    // 2026-09-19 新增（第八次重钉）：cf 行 —— sha16 与 len 双钉（len 变化 = 片段被编辑）
    expect(sha16(composeDecisionDiscipline(["cf"]))).toBe("2f8632a3c7207add")
    expect(composeDecisionDiscipline(["cf"])).toHaveLength(3294)
    // ⚠️ 验收点：on（旧 5 条）与引入 cf 之前**逐字节相同**（旧值 7e3d1639f977e39b / len 6504）
    expect(sha16(composeDecisionDiscipline(parseDecisionClauses("on")))).toBe("2de68de77b7155ad")
    expect(composeDecisionDiscipline(parseDecisionClauses("on"))).toHaveLength(6846)
    // 全 7 条（2026-09-19 起替代旧值 c7610536762bfdfe / len 7671）
    expect(sha16(composeDecisionDiscipline([...DECISION_CLAUSE_ORDER]))).toBe("c4d30ef1b73550f7")
    expect(composeDecisionDiscipline([...DECISION_CLAUSE_ORDER])).toHaveLength(10914)
  })

  it("reflect 侧门控（2026-09-19 起按条款分片段）：cf 只注入反思路，endchk/idem 只注入原反思段", () => {
    const BASE_HEAD = "# Revision discipline for value defects"
    const CF_HEAD = "# Counterfactual revision discipline"
    const reflectOf = (clauses: readonly (typeof DECISION_CLAUSE_ORDER)[number][]) =>
      reflectSystemPrompt("engine-only", "on", "on", clauses)
    // endchk / idem：原反思段（"fallback = 覆盖空洞" + "重复命中检查"），不带 cf 段
    for (const c of ["endchk", "idem"] as const) {
      expect(reflectOf([c])).toContain(BASE_HEAD)
      expect(reflectOf([c])).not.toContain(CF_HEAD)
    }
    // cf 单独开启：只带 cf 反思路 —— 否则单变量 A/B 臂不再是单变量
    expect(reflectOf(["cf"])).toContain(CF_HEAD)
    expect(reflectOf(["cf"])).not.toContain(BASE_HEAD)
    // 两者同开 = 段间空行拼接（与 author 侧段间约定一致；顺序 = 原反思段在前）
    const both = reflectOf(["endchk", "cf"])
    expect(both).toContain(BASE_HEAD)
    expect(both).toContain(CF_HEAD)
    expect(both.indexOf(CF_HEAD)).toBeGreaterThan(both.indexOf(BASE_HEAD))
    // 无关条款不注入任何反思段（占位行连同行尾删除）
    for (const c of ["candsem", "econ", "layers", "phases"] as const) {
      expect(reflectOf([c])).not.toContain(BASE_HEAD)
      expect(reflectOf([c])).not.toContain(CF_HEAD)
    }
  })

  it("off 态隔离：缺省（不传条款）= 显式空集，且与 OFF_BASELINE 同源", () => {
    // 缺省与显式 off 必须同字节 —— 这是"--decision-discipline 默认 off 且逐字节不变"的机械证据
    expect(authorSystemPrompt("off", "off")).toBe(authorSystemPrompt("off", "off", "v1", []))
    expect(reflectSystemPrompt("oracle", "off", "off")).toBe(reflectSystemPrompt("oracle", "off", "off", []))
    // 且与该档既钉基线一致（与 §3.1 的 OFF_BASELINE 同源；2026-09-19 重钉后取新值）。
    // 2026-09-19 cf 批复核：cf 条款的接入**不触** off 态任何字节（占位行删除语义未动）⇒ 值不变。
    // 2026-09-21 fast/slow 口径债批重钉（基座 game-rules.md + sequence-fields.md）后取新值。
    // 2026-10-04 opp.estimate.* 进恒定注入闭集批次再钉（基座 plan-schema-spec.md 新增一行）。
    // 2026-10-04 晚 ②批（worked example 入闭集）第三次再钉（基座 estimate 条目紧邻新增处方行）。
    // 2026-10-04 晚 ③批（L461 收窄 + estimate 反例条款）第四次再钉。
    // 2026-10-04 晚 ④批（estimate 肯定式要求 + 手牌级适用性澄清）第五次再钉。
    expect(sha16(authorSystemPrompt("off", "off"))).toBe("e3c124221e62db77")
  })
})

// ── 路线级审计片段（`--route-audit off|on`；设计矩阵 E）──────────────────

describe("route-audit 提示词片段（--route-audit off|on；缺省 off）", () => {
  const proto = { maxTurns: 5, moduleBudget: 12, perTurnModules: 4, maxPatchOps: 8 }
  // 其余开关取缺省（oracle / on / on / 空条款 / off），只动 route-audit
  const off = buildReflectSystemPrompt(true, proto, true)
  const on = buildReflectSystemPrompt(true, proto, true, "oracle", "on", "on", [], "off", "on")

  it("off（缺省 = 显式 off）逐字节不变，且不含片段/命令名/占位符", () => {
    expect(buildReflectSystemPrompt(true, proto, true, "oracle", "on", "on", [], "off", "off")).toBe(off)
    expect(off).not.toContain("# Route-level audit")
    expect(off).not.toContain("route_audit")
    expect(off).not.toContain("@@ROUTE_AUDIT@@")
  })

  it("on = off + 一个独立段（前缀逐字节相同，只在尾部追加）", () => {
    expect(on.startsWith(`${off}\n\n`)).toBe(true)
    expect(on.slice(off.length + 2).trimStart().startsWith("# Route-level audit")).toBe(true)
  })

  it("on 片段：一次性审计 / 五分支 / 证据闭集 / no-op 禁令 / 不伪造缺陷，且不残留协议占位符", () => {
    // 一次性 + 先于改树
    expect(on).toContain("Submit exactly one `route_audit` command as the first non-`request_modules` command")
    expect(on).toContain("Exactly one audit, before any working-tree change")
    // 五分支与各自的后续命令
    for (const branch of ["keep", "local_revision", "opening_rewrite", "route_switch", "full_reauthor"]) {
      expect(on, branch).toContain(`\`${branch}\``)
    }
    expect(on).toContain("## Branch discipline (the branch you pick is binding)")
    // 证据闭集（不得发明引用）/ 不得伪造路线缺陷 / 不强制重写
    expect(on).toContain("# Evidence refs (closed set)")
    expect(on).toContain("Do not manufacture route defects")
    expect(on).toContain("Do not force a rewrite")
    // G：opening replay no-op 的语义禁令
    expect(on).toContain("The opening replay diff is not evidence")
    expect(on).toContain("It does not prove the route is healthy")
    expect(on).toContain("is not a strength or route-correctness result")
    expect(on).toContain("never use a no-op opening diff to justify `keep`")
    // 占位符不残留（协议模板的 {{…}} 与片段注释里的 @@ 都不该出现在最终提示词里）
    expect(on).not.toMatch(/\{\{[A-Z_]+\}\}/)
    expect(on).not.toContain("@@")
  })

  it("只在 patch 臂出现：无 --patch 的 harness 与 one-shot 路径都不含该段", () => {
    // harness 但不带 patch（多轮 one-shot 修订）⇒ 片段不拼（它是 patch 修订的前置步骤）
    const harnessNoPatch = buildReflectSystemPrompt(true, proto, false, "oracle", "on", "on", [], "off", "on")
    expect(harnessNoPatch).not.toContain("# Route-level audit")
    expect(harnessNoPatch).not.toContain("route_audit")
    // 非 agentic（one-shot）路径没有命令循环，接不住审计
    const oneShot = buildReflectSystemPrompt(false, undefined, false, "oracle", "on", "on", [], "off", "on")
    expect(oneShot).not.toContain("# Route-level audit")
  })

  it("engine-only 变体同样可拼：片段纯英文，且不引入 oracle 字样（变体硬约束）", () => {
    const eo = buildReflectSystemPrompt(true, proto, true, "engine-only", "on", "on", [], "off", "on")
    expect(eo).toContain("# Route-level audit")
    expect(eo).toContain("route_audit")
    expect(eo.toLowerCase()).not.toContain("oracle")
    // 片段本身纯英文（prompt 英文纪律；无中文残留）
    const fragment = eo.slice(eo.indexOf("# Route-level audit"))
    expect(fragment).not.toMatch(/[\u4e00-\u9fff]/)
  })
})

// ── R1（审查 t3）：engine-only 的**完整提示词**（SYSTEM + 首轮 USER）无 oracle ──────
//
// 只查 system 会漏检：`# Route audit evidence` 段由 run-plan-reflect 拼进**首轮 user**
// 消息（system + user 才是模型真正看到的两个面）。本组按 run-plan-reflect 的同一组
// 装配函数拼出完整提示词再查，并覆盖被拒反馈（也会回注模型）。

describe("R1：engine-only 完整提示词（system + 首轮 user）不含 oracle", () => {
  const proto = { maxTurns: 5, moduleBudget: 12, perTurnModules: 4, maxPatchOps: 8 }
  const singleEvidence: RouteAuditEvidence = {
    portfolio: false,
    groups: [{
      label: "vs-hongniu",
      metrics: ["coverage", "fallback", "winRate"],
      openingCandidates: [{ label: "chooseActive-1209", section: "chooseActive", verdict: "mechanism-shift", flipPassed: true }],
    }],
    ruleRefs: new Set(["global:5"]),
    anchorRefs: new Set(["anchor:vs-hongniu:killMath[0]"]),
    alternates: [{ index: 0, chosen: true }, { index: 1, chosen: false }],
    layers: null,
  }
  // portfolio 的**真实装配形态**：无 anchor refs、无 alternates（R3）
  const portfolioEvidence: RouteAuditEvidence = {
    ...singleEvidence,
    portfolio: true,
    groups: [{ ...singleEvidence.groups[0]!, layer: "single:hongniu" }],
    anchorRefs: new Set(),
    alternates: null,
    layers: ["general", "single:hongniu"],
  }

  /** 与 run-plan-reflect 同序：system（route-audit on，engine-only）→ 首轮 user 的证据段 */
  const assemble = (evidence: RouteAuditEvidence): string =>
    `${buildReflectSystemPrompt(true, proto, true, "engine-only", "on", "on", [], "off", "on")}\n\n${formatRouteAuditEvidenceSection(evidence)}`

  it("证据段本身（模型可见的 user 面）不含 oracle：单树与 portfolio 两形态", () => {
    for (const ev of [singleEvidence, portfolioEvidence]) {
      expect(formatRouteAuditEvidenceSection(ev).toLowerCase()).not.toContain("oracle")
    }
  })

  it("SYSTEM + 首轮 USER 的完整装配不含 oracle，且两面都真的在（不是空串比对）", () => {
    for (const ev of [singleEvidence, portfolioEvidence]) {
      const full = assemble(ev)
      expect(full.toLowerCase()).not.toContain("oracle")
      expect(full).toContain("# Route-level audit")
      expect(full).toContain("# Route audit evidence")
      expect(full).toContain("## Available evidence refs (only these are accepted)")
    }
  })

  it("被拒反馈（同样回注模型上下文）也不提 oracle", () => {
    const r = validateRouteAuditCommand({ branch: "keep", branchEvidenceRefs: ["rule:global:999"], reason: "r" }, singleEvidence)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues.join("\n")).toContain("does not appear in this round's evidence")
    expect(r.issues.join("\n").toLowerCase()).not.toContain("oracle")
  })
})

// ── 收敛修复（2026-10-29）：收尾必填域写进 on 侧提示词 ────────────────────────
//
// 实测 A.on k1/k2/k3 都把 scoped verdict 欠账拖到最后一轮才发现（欠 15/21/11 条），
// 说明"证据清单 = 收尾必填域"没被模型读到。修复只落在 route-audit **on** 的两个注入面
// （片段 + 证据段），off 逐字节不变。

describe("收敛修复：on 侧提示词写明收尾必填域与零命中键可引用", () => {
  const proto = { maxTurns: 7, moduleBudget: 12, perTurnModules: 4, maxPatchOps: 8 }
  const off = buildReflectSystemPrompt(true, proto, true)
  const on = buildReflectSystemPrompt(true, proto, true, "engine-only", "on", "on", [], "off", "on")

  it("on 片段：收尾欠账纪律 + 零命中键可引用（含最后一轮不可修复的后果）", () => {
    expect(on).toContain("## Closing the run: the scoped verdict debt (binding)")
    expect(on).toContain("or a zero-hit warning key")
    expect(on).toContain("are also this round's **scoped-review requirement**")
    expect(on).toContain("A rejection on the last turn cannot be repaired")
    // 仍然不伪造 keep 纪律（不得退化成"全树补 keep"）
    expect(on).toContain("do **not** invent keep verdicts for the whole tree")
  })

  it("off（缺省）逐字节不变：这些句子一个字都不进 off 提示词", () => {
    for (const marker of ["scoped-review requirement", "scoped verdict debt", "zero-hit warning key", "Closing the run"]) {
      expect(off, marker).not.toContain(marker)
    }
  })

  it("证据段：必填域清单旁写明 closure scope，且零命中键按闭集成员列出", () => {
    const evidence: RouteAuditEvidence = {
      portfolio: false,
      groups: [{ label: "vs-hongniu", metrics: ["coverage", "winRate"], openingCandidates: [] }],
      ruleRefs: new Set(["global:11", "global:45"]),
      anchorRefs: new Set(),
      alternates: null,
      layers: null,
    }
    const section = formatRouteAuditEvidenceSection(evidence)
    expect(section).toContain("## Closing verdict scope (binding)")
    // F4：必填域要限定在"同时属于本轮声明树"的键上，不能说成清单内全部必填
    expect(section).toContain("Every rule key listed above that is also declared in this round's plan is inside this round's scoped-review requirement")
    expect(section).toContain("A key that is listed above but no longer declared in this round's plan needs no entry")
    expect(section).toContain("zero-hit warning")
    // 零命中键（global:45）确实被列出、可被引用
    expect(section).toContain("  rule:global:45")
    // engine-only 纪律：证据段仍不含 oracle 字样
    expect(section.toLowerCase()).not.toContain("oracle")
    // F4：清单被 40 行上限截断时必须说明"必填集可能大于本清单"
    const truncated = formatRouteAuditEvidenceSection(evidence, { maxRuleRefs: 1 })
    expect(truncated).toContain("more rule keys omitted by the line limit")
    expect(truncated).toContain("the required set below can therefore be larger than what this list prints")
  })
})

/**
 * 演化形态 V3（`--evolution-v3`；2026-12-04 计划演化管线提案 §4.1）的提示词变体。
 *
 * 与前文所有 describe 的关系：V3 **不是**再拼一段片段，而是按逐字节锚点**替换**一批相反
 * 条款（主动早结束 / 联合预留骰 / 护牌调和 / 一次性开局分叉 / 双层对称 V2），因此这里钉三类东西：
 * ① **条款表自洽 + 锚点不漂移**（锚点取自模板原文；模板改了却漏改 V3 条款 ⇒ 这里红）；
 * ② **V3 = false 逐字节等于改动前**（既有 14 条 sha 基线零变化；本档只补 V3 臂自己的基线）；
 * ③ **V3 臂的内容与组合 sha**（12 条新基线：author 4 / reflect 4 / patch 4）。
 *
 * ⚠️ V3 的 12 条 sha 基线**随其锚点所在模板的任何改动而重钉**（锚点模板 = plan-schema-spec /
 * author-system / mesh-authoring / harness-protocol-author / reflect-system(+engine-only) /
 * harness-patch-reflect）：这些模板任何一处变更都会改变 V3 臂字节，正如既有 14 条基线随基座动。
 */
describe("演化形态 V3（--evolution-v3）的条款覆盖与组合基线", () => {
  const sha16 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16)
  const count = (haystack: string, needle: string) => haystack.split(needle).length - 1

  /** 非 V3（改动前）的臂：V3 条款的锚点只可能在这些文本里 */
  const authorPlain = authorSystemPrompt("on", "on", "v2")
  const authorHarnessPlain = buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2")
  const reflectOraclePlain = reflectSystemPrompt("oracle", "on", "on")
  const reflectEnginePlain = reflectSystemPrompt("engine-only", "on", "on")
  const patchHarnessPlain = buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on")

  /** V3 臂（同一旗标态 + evolutionV3=true） */
  const authorV3 = authorSystemPrompt("on", "on", "v2", [], "off", true)
  const authorHarnessV3 = buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2", [], "off", true)
  const reflectOracleV3 = reflectSystemPrompt("oracle", "on", "on", [], "off", true)
  const reflectEngineV3 = reflectSystemPrompt("engine-only", "on", "on", [], "off", true)
  const patchHarnessV3 = buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on", [], "off", "off", true)

  it("条款表自洽：id 唯一、正文非空、marker 在正文里、追加型以锚点开头", () => {
    expect(V3_CLAUSES.length).toBe(14)
    expect(new Set(V3_CLAUSES.map((c) => c.id)).size).toBe(V3_CLAUSES.length)
    // 作用面分组：shared 3（plan-schema-spec 两面共用）/ author 6 / reflect 4 / patch 1
    const bySurface = (s: string) => V3_CLAUSES.filter((c) => c.surface === s).length
    expect([bySurface("shared"), bySurface("author"), bySurface("reflect"), bySurface("patch")]).toEqual([3, 6, 4, 1])
    for (const clause of V3_CLAUSES) {
      expect(clause.replacement.length, clause.id).toBeGreaterThan(0)
      expect(clause.replacement, clause.id).toContain(clause.marker)
      // 追加型条款的正文必须原样保留锚点（否则"追加"名不副实，锚点断言也会失真）
      if (clause.keepsAnchor) expect(clause.replacement.startsWith(clause.anchor), clause.id).toBe(true)
    }
    // 追加型恰好 4 条（原文那句继续存在，只是后面多一段）
    expect(V3_CLAUSES.filter((c) => c.keepsAnchor).map((c) => c.id)).toEqual([
      "author-early-end",
      "author-symmetric-layers",
      "author-symmetric-layers-harness",
      "reflect-layer-keys",
    ])
  })

  it("锚点零漂移：每条条款的锚点仍逐字节出现在它声明的模板原文里", () => {
    // 反例意义：模板改了措辞但 V3 条款没跟 ⇒ 该条款在 V3 臂静默失效（少一条相反条款）
    expect(v3ClauseDrift()).toEqual([])
  })

  it("off 态（evolutionV3=false / 缺省）逐字节等于改动前：既有 sha 基线零变化", () => {
    expect(authorSystemPrompt("on", "on", "v2", [], "off", false)).toBe(authorSystemPrompt("on", "on", "v2"))
    expect(reflectSystemPrompt("oracle", "on", "on", [], "off", false)).toBe(reflectSystemPrompt("oracle", "on", "on"))
    expect(reflectSystemPrompt("engine-only", "on", "on", [], "off", false)).toBe(reflectSystemPrompt("engine-only", "on", "on"))
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on", [], "off", "off", false)).toBe(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on"))
    expect(buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2", [], "off", false)).toBe(buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2"))
    // 既有基线（ON 三档）在 off 态继续成立：本批不重钉任何旧值
    expect(sha16(authorSystemPrompt("on", "on"))).toBe("6c459c6eb30c33fb")
    expect(sha16(reflectSystemPrompt("oracle", "on", "on"))).toBe("2e8962f63f2fb2da")
    expect(sha16(reflectSystemPrompt("engine-only", "on", "on"))).toBe("dfd8437f6a1db256")
    // V3 的 marker 一个字都不进 off 态
    for (const clause of V3_CLAUSES) {
      for (const text of [AUTHOR_SYSTEM_PROMPT, REFLECT_SYSTEM_PROMPT, REFLECT_SYSTEM_PROMPT_ENGINE_ONLY, authorPlain, reflectOraclePlain, reflectEnginePlain, patchHarnessPlain]) {
        expect(text, clause.id).not.toContain(clause.marker)
      }
    }
  })

  it("author 臂：每条 author/shared 条款恰好替换一次（追加型保留原文）", () => {
    for (const clause of V3_CLAUSES) {
      if (clause.surface !== "author" && clause.surface !== "shared") continue
      // harness 协议章节只在 agentic 臂里；其余三条模板都在 one-shot 臂里
      const agentic = clause.templates.includes("harness-protocol-author")
      const before = agentic ? authorHarnessPlain : authorPlain
      const after = agentic ? authorHarnessV3 : authorV3
      expect(count(before, clause.anchor), clause.id).toBe(1)
      expect(count(after, clause.anchor), clause.id).toBe(clause.keepsAnchor ? 1 : 0)
      expect(after, clause.id).toContain(clause.marker)
    }
    // 四条相反条款的原文逐字消失（V3 才有）
    expect(authorV3).not.toContain("is allowed in only three cases")
    expect(authorV3).not.toContain("must not raise a rule's dice gate above its card-face cost")
    expect(authorV3).not.toContain("Keep `duplicates_only: true` (or an explicit `forbid_def_ids`")
    expect(authorV3).not.toContain("**An intent is not a phase.**")
  })

  it("author 臂内容：主动早结束 / 联合预留骰 / 护牌调和 / 一次性开局分叉", () => {
    expect(authorV3).toContain("this round's axis has already landed")
    expect(authorV3).toContain("Only case ④ (ending because nothing matched")
    expect(authorV3).toContain("joint reservation gate")
    expect(authorV3).toContain("a gate held for a next-round follow-up forfeits the dice with the round")
    expect(authorV3).toContain("protect the core, burn the rest")
    expect(authorV3).toContain("one-time directed fork")
    expect(authorV3).toContain("Once locked the fork must not be re-entered")
    // 意图章节仍在，且骨干语义被改写而不是删掉
    expect(authorV3).toContain("# Intent mesh authoring (V2 form")
    expect(authorV3).toContain("An intent is not a phase — but it may be a one-shot fork.")
  })

  it("author 臂内容：双层对称 V2 + 层键 + Single 默认 insertBefore + 首发反事实契约", () => {
    for (const text of [authorV3, authorHarnessV3]) {
      expect(text).toContain("symmetric V2")
      expect(text).toContain("single:<label>:intent:")
      expect(text).toContain('"insertBefore": "global:<priority>"')
      // 首发反事实的可机检契约（与 rule-chain 侧校验同源）：defId token 在 reason 里，
      // when 只要求"真实开局条件"，不要求任何恒真/占位条件
      expect(text).toContain("counterfactual:")
      expect(text).toContain("decimal token")
      expect(text).toContain("do **not** invent an always-true condition")
      expect(text).toContain("never condition on the opponent's hidden hand")
    }
    // insertBefore 不得写到意图局部规则上（与 V2 执行语义一致）
    expect(authorV3).toContain('do **not** put `insertBefore` on `intents[].rules[]`')
    // 不得出现"when 里必须出现 General defId"的旧措辞（父批修正：依据在 reason）
    expect(authorV3).not.toContain("`when` must contain one of the General opener character defIds")
  })

  it("V3 的 mesh 条款只随 v2 出现（v1 组合由 CLI 拒绝，构造器保持 no-op）", () => {
    const v3OnV1 = authorSystemPrompt("on", "on", "v1", [], "off", true)
    // 共享基座条款照常生效（它们与起草形态无关）
    expect(v3OnV1).toContain("this round's axis has already landed")
    // mesh 侧条款不出现（mesh-authoring / mesh-v2-spec 在 v1 下根本不拼）
    expect(v3OnV1).not.toContain("one-time directed fork")
    expect(v3OnV1).not.toContain("# GamePlanV2 intent layer")
  })

  it("reflect 臂：V2 形态可见 + option sequences 钉死 off + 无交叉污染", () => {
    for (const text of [reflectOracleV3, reflectEngineV3]) {
      // ① 完整 mesh spec 进反思面（提案 §4.1：解除对 "v1" 的硬编码）
      expect(text).toContain("# GamePlanV2 intent layer")
      // ② script 面关闭（option sequences 钉死 off）：两处脚本章节都不得出现
      expect(text).not.toContain("# Intent scripts (`script`)")
      expect(text).not.toContain("## Script step readouts")
      // ③ 层键（V3 才有）
      expect(text).toContain("Intent and script keys carry the same layer prefix")
      // ④ 共享基座的三条修订也在反思面生效（否则反思面自相矛盾）
      expect(text).toContain("this round's axis has already landed")
      expect(text).toContain("joint reservation gate")
      expect(text).toContain("protect the core, burn the rest")
      // ⑤ 原相反条款消失
      expect(text).not.toContain("is allowed in only three cases")
      expect(text).not.toContain("must not raise a rule's dice gate above its card-face cost")
    }
    // 变体措辞各自到位、互不串台（engine-only 的锚点是 oracle 锚点的严格前缀 ⇒ 顺序敏感，
    // 由 applyV3Clauses 的"长锚点优先"保证；本断言就是那条保护的反例哨）
    expect(reflectOracleV3).toContain("a **deliberate early end is legal play**")
    expect(reflectOracleV3).toContain("reservations are of two kinds")
    expect(reflectOracleV3).not.toContain("not by itself")
    expect(reflectEngineV3).toContain("a **deliberate early end is legal play**")
    expect(reflectEngineV3).toContain("not by itself")
    expect(reflectEngineV3).not.toContain("reservations are of two kinds")
  })

  it("reflect 臂：option sequences 传 on 也不改变字节（V3 契约钉死 off）", () => {
    expect(reflectSystemPrompt("oracle", "on", "on", [], "on", true)).toBe(reflectOracleV3)
    expect(reflectSystemPrompt("engine-only", "on", "on", [], "on", true)).toBe(reflectEngineV3)
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on", [], "on", "off", true)).toBe(patchHarnessV3)
  })

  it("patch 臂：解除组合模式下意图局部规则不可单条 revise/remove 的禁令（V3 才有）", () => {
    expect(patchHarnessPlain).toContain("intent-local ruleRefs carry **no** layer prefix")
    expect(patchHarnessPlain).not.toContain("intent-local rules **are** addressable inside a layer")
    expect(patchHarnessV3).not.toContain("intent-local ruleRefs carry **no** layer prefix")
    expect(patchHarnessV3).toContain("intent-local rules **are** addressable inside a layer")
    expect(patchHarnessV3).toContain("general:intent:<intentId>:global:<priority>")
    // patch 臂同时含 V3 的 reflect 基础段与 patch 章节
    expect(patchHarnessV3).toContain("a **deliberate early end is legal play**")
    expect(patchHarnessV3).toContain("# GamePlanV2 intent layer")
  })

  it("V3 臂不残留占位符（多档旗标态 × 两变体）", () => {
    for (const text of [
      authorV3,
      authorHarnessV3,
      buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "off", true),
      reflectOracleV3,
      reflectEngineV3,
      patchHarnessV3,
      buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true),
    ]) {
      expect(text).not.toMatch(/@@[A-Z_]+@@/)
      expect(text).not.toMatch(/\{\{[A-Z_]+\}\}/)
    }
  })

  it("authorSystemPromptFor：evolutionV3 三条起草路径都透传（缺省 false 逐字节等于直接构造）", () => {
    const base = { moduleBudget: 12, perTurnModules: 4, compressionPrompt: "on" as const, strategyForm: "v2" as const }
    expect(authorSystemPromptFor({ ...base, candidates: undefined, turns: 1, evolutionV3: true })).toBe(authorV3)
    expect(authorSystemPromptFor({ ...base, candidates: 3, turns: 1, evolutionV3: true })).toBe(buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "off", true))
    // agentic 臂：同一 PROTOCOL 数值下与直接构造逐字节一致
    expect(authorSystemPromptFor({ ...base, candidates: undefined, turns: 6, evolutionV3: true })).toBe(authorHarnessV3)
    expect(authorSystemPromptFor({ ...base, candidates: undefined, turns: 1 })).toBe(authorPlain)
    expect(authorSystemPromptFor({ ...base, candidates: undefined, turns: 1, evolutionV3: false })).toBe(authorPlain)
  })

  /**
   * V3 臂的 12 条 sha16 基线（首次钉定：2026-12-04）。
   *
   * 复核口径：与同档非 V3 臂**同一旗标态**，只把最后一个实参置 true；协议数值取本文件
   * 模块级的 `PROTOCOL`（maxTurns 6 / moduleBudget 12 / perTurnModules 4 / maxPatchOps 8）——
   * 换协议数值即换字节，不得用其它数字复核本档。
   *
   * 2026-12-05 重钉（mesh-authoring 写作纪律去字段路径，同 V2_BASELINE）：仅 author 值动。
   *   旧 → 新：26c7897c63d438e9 → 2144ad147b030d4e。
   */
  const V3_BASELINE = {
    author: "2144ad147b030d4e",
    authorHarness: "caeeb02889211097",
    authorCandidates: "94ebee606535c74a",
    authorCompressionOff: "28730f1099dc8ce1",
    reflectOracle: "0a39a78078cd2f2f",
    reflectEngineOnly: "9bc4c8c1c9c2180a",
    reflectOracleCompressionOff: "88b6fb84241dbfad",
    reflectEngineOnlyCompressionOff: "420fb2bd003e4230",
    patchOracleHarness: "dfe0b82261a218b2",
    patchEngineOnlyHarness: "5aeceb5ddf55516a",
    patchOracleHarnessCompressionOff: "6e570ebfb235c674",
    patchEngineOnlyHarnessCompressionOff: "09566315fdaccf1d",
  } as const

  it("V3 臂 sha 基线（12 条；同一旗标态只翻 evolutionV3）", () => {
    expect(sha16(authorSystemPrompt("on", "on", "v2", [], "off", true))).toBe(V3_BASELINE.author)
    expect(sha16(buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2", [], "off", true))).toBe(V3_BASELINE.authorHarness)
    expect(sha16(buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "off", true))).toBe(V3_BASELINE.authorCandidates)
    expect(sha16(authorSystemPrompt("off", "on", "v2", [], "off", true))).toBe(V3_BASELINE.authorCompressionOff)
    expect(sha16(reflectSystemPrompt("oracle", "on", "on", [], "off", true))).toBe(V3_BASELINE.reflectOracle)
    expect(sha16(reflectSystemPrompt("engine-only", "on", "on", [], "off", true))).toBe(V3_BASELINE.reflectEngineOnly)
    expect(sha16(reflectSystemPrompt("oracle", "off", "on", [], "off", true))).toBe(V3_BASELINE.reflectOracleCompressionOff)
    expect(sha16(reflectSystemPrompt("engine-only", "off", "on", [], "off", true))).toBe(V3_BASELINE.reflectEngineOnlyCompressionOff)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on", [], "off", "off", true))).toBe(V3_BASELINE.patchOracleHarness)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true))).toBe(V3_BASELINE.patchEngineOnlyHarness)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "off", "on", [], "off", "off", true))).toBe(V3_BASELINE.patchOracleHarnessCompressionOff)
    expect(sha16(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "off", "on", [], "off", "off", true))).toBe(V3_BASELINE.patchEngineOnlyHarnessCompressionOff)
  })

  it("V3 与既有档位正交：route-audit / 决策纪律 / 序列设施关掉时条款覆盖照常生效", () => {
    // route-audit 片段仍追加在 patch 之后（V3 不改它的位置）
    const withAudit = buildReflectSystemPrompt(true, PROTOCOL, true, "oracle", "on", "on", [], "off", "on", true)
    expect(withAudit.startsWith(patchHarnessV3)).toBe(true)
    expect(withAudit).toContain("# Route-level audit")
    // 决策纪律条款集 + V3：两套注入互不干扰
    const withDiscipline = authorSystemPrompt("on", "on", "v2", ["endchk", "idem"], "off", true)
    expect(withDiscipline).toContain("this round's axis has already landed")
    expect(withDiscipline).toContain("must be written as an explicit rule whose `when` names")
    // 序列设施 off（控制臂）+ V3：条款覆盖仍然生效，且不进序列设施章节
    const seqOffV3 = authorSystemPrompt("off", "off", "v2", [], "off", true)
    expect(seqOffV3).toContain("protect the core, burn the rest")
    expect(seqOffV3).not.toContain("# Sequence facilities")
  })
})

/**
 * 演化形态 V4（`--evolution-v4`；2026-12-09 V4 提案「全周期状态机结构约束」+ 阶段三）。
 *
 * V4 与 V3 的关系是**增量**：`--evolution-v4` 必须同时给 `--evolution-v3`，因此这里钉的是
 * ① **缺省态逐字节不变**（`evolutionV4 = false` / 缺省 ⇒ 同一字符串引用；V3 与旧臂零变化）；
 * ② **V4 条款表自洽 + 锚点零漂移**（锚点住在 **V3 的产物**里：V4 反转的正是 V3 写进去的
 *    那几句相反条款，所以漂移检查必须端到端，见 `v4ClauseDrift()`）；
 * ③ **V4 臂的内容**：`phaseClass` 三类词表与四条结构要求进了 shared 基座；「意图不得复刻
 *    阶段切换」被反转；反射侧追加「阶段覆盖 vs 意图局部选错动作」两分诊断；重写侧追加
 *    阶段网契约段。
 */
describe("演化形态 V4（--evolution-v4）的全周期阶段提示词", () => {
  const sha16 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16)

  /** V3 臂（V4 的基座；V4 条款只在这上面生效） */
  const authorV3 = authorSystemPrompt("on", "on", "v2", [], "off", true)
  const authorV3Harness = buildAuthorSystemPrompt(true, PROTOCOL, "on", "on", "v2", [], "off", true)
  const reflectV3 = reflectSystemPrompt("engine-only", "on", "on", [], "off", true)
  const patchV3 = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true)

  /** V4 臂（同一旗标态 + V4 覆盖） */
  const authorV4 = applyV4AuthorOverlay(authorV3, true)
  const reflectV4 = applyV4ReflectOverlay(reflectV3, true)

  it("缺省态零改动：overlay(false) 返回**同一个字符串**，V3 与旧臂逐字节不变", () => {
    expect(applyV4AuthorOverlay(authorV3, false)).toBe(authorV3)
    expect(applyV4ReflectOverlay(reflectV3, false)).toBe(reflectV3)
    // V3 与既有档位：V4 关闭时一个 V4 marker 都不出现
    for (const clause of V4_CLAUSES) expect(authorV3).not.toContain(clause.marker)
    expect(reflectV3).not.toContain("# V4 full-cycle diagnosis")
    // 既有 sha 基线在 V4 关闭态继续成立（V4 不重钉任何旧值）
    expect(sha16(authorSystemPrompt("on", "on"))).toBe("6c459c6eb30c33fb")
    expect(sha16(reflectSystemPrompt("oracle", "on", "on"))).toBe("2e8962f63f2fb2da")
    expect(sha16(reflectSystemPrompt("engine-only", "on", "on"))).toBe("dfd8437f6a1db256")
  })

  it("条款表自洽：id 唯一、正文非空、marker 在正文里、追加型以锚点开头", () => {
    expect(V4_CLAUSES.map((c) => c.id)).toEqual(["mesh-spec-stages", "author-mesh-stages", "author-mesh-fork-failure"])
    expect(new Set(V4_CLAUSES.map((c) => c.id)).size).toBe(V4_CLAUSES.length)
    for (const clause of V4_CLAUSES) {
      expect(clause.replacement.length, clause.id).toBeGreaterThan(0)
      expect(clause.replacement, clause.id).toContain(clause.marker)
      if (clause.keepsAnchor) expect(clause.replacement.startsWith(clause.anchor), clause.id).toBe(true)
    }
    // 只有 shared 那一条是追加型（其余两条是纯替换：V4 要反掉 V3 的原句）
    expect(V4_CLAUSES.filter((c) => c.keepsAnchor).map((c) => c.id)).toEqual(["mesh-spec-stages"])
  })

  it("锚点零漂移：每条 V4 条款的锚点仍逐字节出现在 V3 应用后的产物里", () => {
    // 反例意义：V3 的替换正文改了措辞但 V4 条款没跟 ⇒ V4 臂静默少一条翻转
    expect(v4ClauseDrift()).toEqual([])
  })

  it("author 侧：V3 的「意图不得复刻阶段切换」被反转，三类阶段词表与结构要求进提示词", () => {
    // 纯替换：V3 那句原话必须消失（否则模型看到两套相反纪律）
    expect(authorV4).not.toContain("Do not use intents to reproduce round- or stage-switching")
    expect(authorV4).not.toContain("that is a phase in disguise, not a fork")
    // V4 的替代正文与词表
    expect(authorV4).toContain("the intent mesh **is** the full-cycle stage machine")
    expect(authorV4).toContain("a mesh that only fires in round 1")
    // 闭集词表（shared 基座列三值；author 条款给 opening 的显式写法）
    expect(authorV4).toContain('`phaseClass` ∈ `\"opening\"` / `\"convert\"` / `\"close\"`')
    expect(authorV4).toContain('`phaseClass: \"opening\"`')
    // shared 基座的字段说明四条结构要求
    expect(authorV4).toContain("V4 stage classes (`phaseClass`; required in the V4 arm)")
    expect(authorV4).toContain("at least one intent of **each** class")
    expect(authorV4).toContain("different** classes (a cross-stage transition")
    expect(authorV4).toContain("after round 1")
    // 锚点本体（追加型）仍在：V3 的其余条款一条不少
    expect(authorV4).toContain("protect the core, burn the rest")
    expect(authorV4).toContain("both costs in one `when`")
    // 只翻必须翻的两句：V3 的其它相反条款原文不复原
    expect(authorV4).not.toContain("is allowed in only three cases")
  })

  it("author 侧：harness 协议章节与候选模式两条起草路径同样带 V4 覆盖", () => {
    const harnessV4 = applyV4AuthorOverlay(authorV3Harness, true)
    expect(harnessV4).toContain("the intent mesh **is** the full-cycle stage machine")
    expect(harnessV4.startsWith(applyV4AuthorOverlay(authorV3, true))).toBe(true)
    // 候选模式：覆盖层作用在完整系统提示词（含候选章节）上，章节本身不被改写
    const candidates = buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "off", true)
    const candidatesV4 = applyV4AuthorOverlay(candidates, true)
    expect(candidatesV4).toContain("Candidate drafting mode")
    expect(candidatesV4).toContain("the intent mesh **is** the full-cycle stage machine")
  })

  it("reflect 侧：追加两分诊断段（阶段覆盖 vs 意图局部选错动作），且不动 patch 协议顺序", () => {
    // 不是纯前缀追加：shared 条款会在原地替换（`phaseClass` 字段说明进 reflect 的 schema 段），
    // 所以"V3 的内容都还在 + V4 段落在末尾"才是正确判据
    expect(reflectV4.endsWith(reflectV4.slice(reflectV4.indexOf("# V4 full-cycle diagnosis")))).toBe(true)
    expect(reflectV4).toContain("# V4 full-cycle diagnosis")
    expect(reflectV4).toContain("No intent active in the mid/late game")
    expect(reflectV4).toContain("Intent active but the chosen action is worse than an available alternative")
    // 意图局部补丁的层键形态：必须点名可寻址的目标，否则模型无从下手
    expect(reflectV4).toContain("general:intent:<intentId>:global:<priority>")
    // V3 的层键条款仍在（V4 不覆盖它们）
    expect(reflectV4).toContain("Intent and script keys carry the same layer prefix")
    // patch 臂：V3 的 patch 产物原样，V4 段追加在最后
    const patchV4 = applyV4ReflectOverlay(patchV3, true)
    // patch 协议章节仍在（V4 不改它的位置/内容），V4 段追加在全文最后
    expect(patchV4).toContain("# patch revision protocol (enabled this round)")
    expect(patchV4.indexOf("# V4 full-cycle diagnosis")).toBeGreaterThan(patchV3.length - 1)
    expect(patchV4).toContain("# V4 full-cycle diagnosis")
  })

  it("重写侧：V4 契约段（四条结构约束 + 意图局部修补口径）非空且只在 V4 拼", () => {
    expect(V4_REWRITE_APPENDIX).toContain("# V4 stage-mesh contract")
    expect(V4_REWRITE_APPENDIX).toContain("every general-layer intent declares `phaseClass`")
    expect(V4_REWRITE_APPENDIX).toContain("at least one `next` out-edge connects intents of **different** classes")
    expect(V4_REWRITE_APPENDIX).toContain("general:intent:<id>:global:<priority>")
    expect(V4_REWRITE_APPENDIX).not.toContain("{{")
  })
})

describe("applyV3PromptFixes（臂 B/C/D 定向提示词修复，缺省完全不动）", () => {
  const authorV3 = authorSystemPromptFor({
    candidates: undefined,
    turns: 9,
    moduleBudget: 12,
    perTurnModules: 4,
    compressionPrompt: "on",
    sequenceFields: "on",
    strategyForm: "v2",
    evolutionV3: true,
  })

  it("臂 B：移除四处 V3 自相矛盾措辞（author / reflect / patch / rewrite）", () => {
    const fixedAuthor = applyV3PromptFixes(authorV3)
    expect(authorV3).toContain("Single layer is prepended as a whole and unmatched decisions descend to General")
    expect(fixedAuthor).not.toContain("Single layer is prepended as a whole and unmatched decisions descend to General")
    expect(fixedAuthor).toContain("[single.head, general.head, single.floor(unanchored), general.floor]")

    const patchV3 = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "off", "on", ["layers"], "off", "off", true)
    const fixedPatch = applyV3PromptFixes(patchV3)
    expect(patchV3).toContain('"this opponent punishes the default starter in rounds 1-2"')
    expect(fixedPatch).not.toContain('"this opponent punishes the default starter in rounds 1-2"')
    expect(fixedPatch).toContain("counterfactual:")
    expect(fixedPatch).not.toContain("Single rule shadows every General rule (kills and defensive switches included)")
  })

  it("臂 C (defaultOpener=true)：放行无 when 默认首发覆盖并更新 patch 范例", () => {
    const patchV3 = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "off", "on", [], "off", "off", true)
    const fixedC = applyV3PromptFixes(patchV3, { defaultOpener: true })
    expect(fixedC).toContain("Unconditional Single Default-Opener Override Enabled")
    expect(fixedC).toContain("counterfactual: vs General opener 1404")
  })

  it("臂 D (independentSingle=true)：去除继承/insertBefore 口径并注入独立自包含契约", () => {
    const fixedD = applyV3PromptFixes(authorV3, { independentSingle: true })
    expect(fixedD).toContain("Independent Single Architecture")
    expect(fixedD).toContain("Do NOT emit `insertBefore`")
    expect(fixedD).not.toContain("do not copy common rules into Single")
  })
})

// ── 方向五：--v3-cand-predicates 追加只读谓词片段（缺省关闭时逐字节不变）──
describe("cand-predicates opt-in 片段（缺省关闭逐字节不变）", () => {
  const sha16 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16)
  it("关闭态：reflect 系统提示词与默认逐字节相同，且不含 cand.exists.*", () => {
    const patch = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true)
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true, false, false)).toBe(patch)
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true, false, false, false)).toBe(patch)
    expect(patch).not.toContain("cand.exists")
    expect(sha16(reflectSystemPrompt("engine-only", "on", "on", [], "off", true))).toBe("9bc4c8c1c9c2180a")
  })
  it("开启态：在成品末尾追加 candidate-predicates 文档（7 形态 + 前台边界 + 不可评估口径），不影响 sha 基线", () => {
    const off = reflectSystemPrompt("engine-only", "on", "on", [], "off", true)
    const on = reflectSystemPrompt("engine-only", "on", "on", [], "off", true, false, false, true)
    expect(on.startsWith(off)).toBe(true)
    expect(on.slice(off.length).trim().length).toBeGreaterThan(0)
    for (const form of [
      "cand.exists.skill.<skill_def_id>",
      "cand.exists.skill.<skill_def_id>.kills",
      "cand.exists.skill.<skill_def_id>.killsActive",
      "cand.exists.card.<card_def_id>",
      "cand.exists.switch.<char_def_id>",
      "cand.exists.anyKills",
      "cand.exists.anyKillsActive",
    ]) expect(on).toContain(form)
    expect(on).toContain("backstage defeat is not attributed to the front")
    expect(on).toContain("unknown/not-evaluable")
  })

  it("author 关闭态：默认 / 显式 false / authorSystemPromptFor 缺省与改动前逐字节相同，且不含 cand.exists.*", () => {
    const base = authorSystemPrompt("on", "on", "v2", [], "off", true)
    expect(authorSystemPrompt("on", "on", "v2", [], "off", true, false, false)).toBe(base)
    expect(base).not.toContain("cand.exists")
    const viaFor = authorSystemPromptFor({
      candidates: undefined,
      turns: 1,
      moduleBudget: 12,
      perTurnModules: 4,
      compressionPrompt: "on",
      sequenceFields: "on",
      strategyForm: "v2",
      evolutionV3: true,
    })
    expect(viaFor).toBe(base)
    expect(viaFor).not.toContain("cand.exists")
  })

  it("author 开启态：三条构造入口末尾追加 candidate-predicates 文档（one-shot / harness / candidates）", () => {
    const off = authorSystemPrompt("on", "on", "v2", [], "off", true)
    const on = authorSystemPrompt("on", "on", "v2", [], "off", true, false, true)
    expect(on.startsWith(off)).toBe(true)
    expect(on.slice(off.length).trim().length).toBeGreaterThan(0)
    for (const form of [
      "cand.exists.skill.<skill_def_id>",
      "cand.exists.skill.<skill_def_id>.kills",
      "cand.exists.skill.<skill_def_id>.killsActive",
      "cand.exists.card.<card_def_id>",
      "cand.exists.switch.<char_def_id>",
      "cand.exists.anyKills",
      "cand.exists.anyKillsActive",
    ]) expect(on).toContain(form)
    expect(on).toContain("unknown/not-evaluable")

    const harnessProtocol = { ...PROTOCOL, maxTurns: 9 }
    const harnessOff = buildAuthorSystemPrompt(true, harnessProtocol, "on", "on", "v2", [], "off", true)
    const harnessOn = buildAuthorSystemPrompt(true, harnessProtocol, "on", "on", "v2", [], "off", true, false, true)
    expect(harnessOff).not.toContain("cand.exists")
    expect(harnessOn).toContain("cand.exists.anyKills")
    // author 基础段（含候选谓词文档）后仍接 harness 协议章节
    expect(harnessOn).toBe(`${on}\n\n${harnessOff.slice(harnessOff.indexOf("# Multi-round drafting protocol"))}`)

    const candidatesOff = buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "off", true)
    const candidatesOn = buildCandidatesSystemPrompt(3, "on", "on", "v2", [], "off", true, false, true)
    expect(candidatesOff).not.toContain("cand.exists")
    expect(candidatesOn).toContain("cand.exists.skill.<skill_def_id>.kills")

    const viaFor = authorSystemPromptFor({
      candidates: undefined,
      turns: 9,
      moduleBudget: 12,
      perTurnModules: 4,
      compressionPrompt: "on",
      sequenceFields: "on",
      strategyForm: "v2",
      evolutionV3: true,
      candPredicates: true,
    })
    const viaForHarness = authorSystemPromptFor({
      candidates: undefined,
      turns: 9,
      moduleBudget: 12,
      perTurnModules: 4,
      compressionPrompt: "on",
      sequenceFields: "on",
      strategyForm: "v2",
      evolutionV3: true,
      candPredicates: true,
    })
    expect(viaForHarness).toBe(harnessOn)
    expect(viaForHarness).not.toBe(harnessOff)
  })
})

describe("--v3-then-fallbacks opt-in 提示词片段", () => {
  it("关闭态逐字节不变（含默认参数与显式 false）", () => {
    const base = reflectSystemPrompt("engine-only", "on", "on", [], "off", true)
    expect(reflectSystemPrompt("engine-only", "on", "on", [], "off", true, false, false, false)).toBe(base)
    expect(reflectSystemPrompt("engine-only", "on", "on", [], "off", true, false, false, false, false)).toBe(base)
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true, false, false, false, false))
      .toBe(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true, false, false, false))
  })

  it("开启态追加 then-fallbacks 片段，且不触碰 candidate-predicates 关闭路径", () => {
    const off = reflectSystemPrompt("engine-only", "on", "on", [], "off", true)
    const on = reflectSystemPrompt("engine-only", "on", "on", [], "off", true, false, false, false, true)
    expect(on.startsWith(off)).toBe(true)
    expect(on.slice(off.length)).toContain("# In-rule action fallback chains (`thenFallbacks`, opt-in expression surface)")
    expect(on).toContain("thenFallbacks")
    expect(on).toContain("`sets` / `setsTurn` are **not** written")
    expect(on).not.toContain("cand.exists.skill.<skill_def_id>.killsActive")
    const harnessOn = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true, false, false, false, true)
    expect(harnessOn).toContain("thenFallbacks")
  })
})
