// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * fields-lint — GamePlanV1 规则链的静态 lint（warnings，不阻断校验）。
 *
 * 封闭字段集合使大量链级问题可静态发现；这里只做无假阳性的保守检查：
 * ① 链内条件包含关系（早位规则遮蔽晚位规则——后者仅在早位 thenMiss 后可达）。
 *    **F3（2026-09-20）**：配对在**执行序**里做（priority 升序 + 同 priority 保原序，
 *    与执行期 rule-chain.ts 的 combinedChain 同一稳定排序口径）——validate 不要求
 *    rules 数组有序，按数组序配对会把遮蔽方向完全报反（priority 1 才是先执行者）；
 *    finding 的 path 仍取**原数组下标**（模型按 JSON 数组定位）；
 *    **preview 优先级阶梯豁免（2026-12-05）**：早位 `then` 带 `kills: true` / `damage_min`
 *    且晚位是**另一个动作**时，不报条件包含（含 identical-when、含跨 scope ①c）——
 *    预演过滤不成立的那一拍早位不产候选、晚位照常命中，这是「能斩杀先斩杀，否则走正常线」
 *    的优先级阶梯，不是死规则信号；两侧 `then` 完全相同时**仍报**（能证明的必然遮蔽），
 *    判据见 `previewFilteredPriorityLadder`；
 * ①b 恒真闸（**判据 A**，2026-09-20）：when 为空、或 when 的**全部**原子条件都是
 *    构造性恒真谓词（白名单见 `isTautologicalPredicate`：`round >= 1` /
 *    `(self|opponent).aliveCount >= 1`，从严、宁漏不误判；含 anyOf 组即不算）的规则
 *    逐条报 finding——恒真闸会吞掉链上其后的一切规则（含真正的 fallback）。
 *    **preview 硬过滤豁免（2026-12-05）**：`then` 带 `kills: true` / `damage_min` 的规则
 *    **不是**恒真闸——这两个条件在候选预演上求值，不满足时该拍**不产候选**（`thenMiss`
 *    记 `preview-filtered`，见 action-match.ts 的四分），后续规则照常可达。旧实现把它报成
 *    「first-matches everywhere … shadows all later rules」是假阳性（伪遮蔽），现在整条
 *    不报；判据见 `isPreviewFilteredThen`。
 * ①c 跨 scope 遮蔽（**F4**，2026-09-20）：执行期同一 layer 的链 = 「命中的该 phase
 *    规则 + 该 layer 的 global 规则」按 priority 稳定混排（rule-chain.ts），故分链
 *    独立配对看不到 global ↔ phase 的遮蔽。这里对每个 phase 构造该组合链再配对，
 *    **只报「global 早位 when ⊆ phase 晚位」的跨 scope 单向遮蔽**（措辞 review 风格、
 *    不自动判死；反向「phase 早位 ⊆ global 晚位」与 phase↔phase 一律不报——前者静态
 *    无法确认该 phase 会被选为命中阶段，后者永不同链）；同 scope 对已在 ① 报过，
 *    此处跳过，避免同一事实两条 finding；
 * ② 同链 when 完全重复（同 F3 执行序口径）；
 * ③ 单规则 when 内同字段条件矛盾（== 冲突 / 数值区间为空）；
 * ④ 卡面数值校核（2026-09-08，需 ctx：骰子闸 vs 费用、HP 阈值 vs 上限、
 *    damage_min vs 字面量基础伤害）——纯机械比对，真值**全部来自
 *    card-face-table 的 @gi-tcg/data 源码静态扫描**（费用/HP/基础伤害同源，
 *    含 `.since`/`.until` 版本变体），零网络、零资产接口。
 *    useSkill 的技能持有者从 when 的 `self.active.defId ==` 推导（数字 target
 *    是对手侧伤害目标，见 action-match.ts），推不出即跳过该项校核；技能按
 *    同类型**全变体最宽松匹配**（如纳西妲两个元素战技 17032 3草 / 17033 5草：
 *    闸能支付任一变体即不报，伤害按**Σ 字面量段**（P1-5）任一变体 + 2 余量满足即不报，
 *    dynamic 变体改落信息级 finding——不再静默放行，见 ④d 注释）；
 *    then 带 `skill_def_id` 时改用**精确变体**（该技能自己的费用/基础伤害），并做
 *    存在性校核（必须属于己方任一角色的技能，需 ctx.deck）。
 *    **F5（2026-09-20）**：damage_min 腿的 playCard 分支用卡面字面伤害做**同口径**
 *    校核（任一字面量伤害条目 + 2 余量 ≥ damage_min 即不报；`dynamic` 卡跳过；
 *    卡面确无字面伤害条目（非 dynamic）⇒ 基准 0——playCard 的 damage_min 比的是
 *    preview 对**对手**的伤害，无字面伤害的牌（如治疗支援 321006）恒为 0）；
 *    **F6（2026-09-20）**：HP 阈值腿另覆盖 `(self|opponent).active.hp`——持有者从
 *    同 when 的**同侧** `<side>.active.defId ==` 推导（`activeOwnerOf`），推不出即
 *    跳过（宁漏不误判）。
 *    费用腿的 **c2 降级**（2026-09-19 P3，方案 §2.2(c)/§2.4 风险 7）：报 under
 *    （`suspected cost mistake`）前先扫**该规则自身 when** 的费用修正来源（
 *    `scanCostSourceConditions`）——when 点名了减费来源（support/status 的
 *    `costModsOf(id).deducts`，或手牌附着 202）→ 降级为 informational（低于卡面费
 *    是设计意图）；when 点名了赋能（手牌附着 206，费用被改写为无色任意骰）→ **元素闸
 *    整腿跳过**（费型已改写，比较无意义；`dice.total` 比的是骰子**数量**，206 保留数量，
 *    故不跳过）。over 判据不动（预留骰语义仍成立）；
 *    `*.equipped.<tag>` 形态因无 tag → defId 反查而不覆盖（已知缺口，见
 *    `scanCostSourceConditions` 注释）。
 * ⑤ 重复模式（2026-09-11，纯结构、**不需要 ctx**）：pattern-stats.ts 的
 *    P1 跨 scope 逐字复制 / P1b 同 then 的跨 scope 真子集对 / P2 克隆家族 /
 *    P3 id 自冗余 / P4 低信息量 dice 闸 / P5 mulligan 空键样板，逐条转译为
 *    kind="repetition" 的 finding（路径取该 issue 的首个 ruleRef）。P3/P4/P5 用
 *    "safe to delete"、P1 给 hoist 建议、P2/P4b/P1b 用 "review" 措辞（不自动判死；
 *    合并会改变 first-match 顺序语义）。
 *    P1b 只报**跨 scope**对：同 scope 对已在 ① 的链级条件包含检查里报过（见
 *    pattern-stats.ts 的 P1b 段注释），避免同一事实两条 finding。
 * ⑥ 旗标链（sequence，2026-09-15，纯结构、**不需要 ctx**）：序列设施（F1 旗标
 *    `sets`/`setsTurn` + F2 动作史）的链失效形态，5 个子类——① dead-end（写旗标
 *    但全树无读侧）② orphan（读旗标但全树无写侧）③ diluted（规则的序列字段引用
 *    **全部**只落在 anyOf 组内，setup 实际不被要求）④ inverse pair（两条规则 then
 *    逐字节相同、一正一反读同名旗标：fallback 遮蔽链的净贡献）⑤ saturation setup
 *    （链 setup 的 when 挂能量饱和闸 `<….energy> >= "$<….maxEnergy"`——**统计上罕见的
 *    入口**（setup-never-fires），文案给替代形态：能量区间闸（energy >= 1 and energy < max）
 *    或旗标式进展标记；2026-09-15 第六轮文案升级，判据不变）。
 *    另含**第 6 个子类**（**判据 B**，2026-09-20）**latch 只写不复位**：`sets`（对局
 *    作用域旗标）写过、且全树无任何规则把同名旗标写回 false（v1 schema 结构上不存在
 *    写 false 入口，且对局作用域无复位点）⇒ 该旗标一经置位终身有效；`setsTurn`
 *    （回合作用域，回合切换自动清零）不报。判据与 pattern-stats.ts 的
 *    `probeFlagLatches` 同源（复用同一规则池与旗标键规范化）。
 *    判据与 pattern-stats.ts 的 `probeSequenceChains` **同一套纯函数**（本文件只转译，
 *    不重复实现，避免两份判据漂移）；逐条 finding 的 path 取该 finding 的主规则 ruleRef。
 * ⑧ 理由层即时性（`reason-immediacy`，2026-09-21，advisory、**需 ctx.cardFace**）：
 *    「理由文本声称某张牌的骰/充能/抓牌是**打出即得**，而该卡的对应产出是**触发式**」
 *    的幻觉校核（取证：`output/opening-candidates-20260921/BOAR-PRINCESS-CHECK.md`——
 *    d7 把野猪公主 332025「装备被弃置时 +1 万能（上限 2）」写成「打出即得 1 万能骰」，
 *    而 validate 对 reason 只查非空、7 类 lint 零 `reason` 覆盖）。
 *
 *    两条腿（都命中才报，缺一不报）：
 *    ① 机械引用腿——该条目**可机械定位**到某张卡：`then.{action_case:playCard,
 *       card_def_id}` / when 的 `hand.hasCard.<defId>`（兼容旧写法 `hand.has.<defId>`）/
 *       `opening.mulligan[].{keep,toss}.cardDefId` / `selectCard[].choose.cardDefId`；
 *    ② 事实腿——`card-face-table` 的 `triggerDerived`（**触发标记之后**的产出口，
 *       见 `CardFaceTriggerDerived`：`.on(` / `.onDispose(` / `.toCombatStatus(` /
 *       `.toStatus(`；判据在 card-face-table.ts，本文件不重复实现）在该卡上落了
 *       `dice`/`draws`/`energy` 中至少一键；
 *    ③ 文本腿——`reason` 命中即时词表 `REASON_IMMEDIACY_PATTERNS`（中英双组词表，
 *       常量、可单测）。
 *
 *    **窄口径 + 绝不阻断**：本类只是 advisory——lint 全部 finding 都不进 validateGamePlan
 *    的 ok 判定，author/reflect 侧走既有 issue 回注通道（`--repair` 预算内重试、预算耗尽
 *    照现状落盘），**不新增硬闸、不改 reason 的自由文本地位**。已知边界：词表命中是
 *    纯文本判据（不做 NLP），误报由「引用腿 + 触发式事实腿」两道机械前提压制；
 *    触发式事实只在卡面表非空时可得（表缺失 ⇒ 整类静默不跑，与 ④ 的降级态同口径）。
 * ⑪ defId↔reason 一致性（`reason-defid`，2026-10-05，advisory、**需 ctx.cardFace**）：
 *    「reason 散文里写的是**另一张卡**的全名，而机械引用槽位指的是别的牌」的校核——
 *    取证 `output/opp-estimate-plan-ab-20261004/REPORT.md` §5.2：4.6 闸写
 *    `opp.estimate.holdP.332037`（噔噔！）而 reason 说「热诚之火」（真身 331302），
 *    两张都 ×2 故闸照点、守错了牌；现有 ①–⑩ 类校核与锚点机检全不覆盖 defId↔reason
 *    一致性（agent-anchor-check 只对 killMath/comboLines 的卡名，不读 when 的 defId）。
 *    判据（窄口径、零误报优先，实现见 `reasonDefIdFindings`）：只收**两个**引用槽位
 *    （when 的 `opp.estimate.holdP.<defId>`、then 的 `card_def_id`）；词表只收 card 类别名
 *    （含 `元素共鸣：X` 一类「类别前缀：真名」的**尾段别名**，名字长度 < 2 不收；`X·Y`
 *    的尾段**不收**——`鼓舞/宁静/疗愈` 一类通用词会与散文/战斗状态名撞车，是最大误报源）；
 *    同名多 defId（歧义）的名字整体弃用；reason 命中**被引用卡**、或命中**全树任何规则
 *    引用到的**卡 ⇒ 不报（宁漏）；命中的名字若是另一个命中名的真子串 ⇒ 只按最长名报。
 *    **可单独成案的引用侧只有 holdP**；then 的 `card_def_id` 只进引用集（排除出命中 +
 *    被 reason 命名时抑制报错——事故现场的 333003 莲花酥正是靠这一点没被列成"另一张卡"），
 *    理由 = 实测（952 份真实归档计划 / 1024 棵树）：把 then 也当可成案侧会**额外**出 84 条
 *    finding（遍布 71 份计划）且**全是**"reason 用别的卡解释这次行动"的假阳，而 holdP 侧
 *    在同一语料只出 **1** 条（正是 §5.2 的 4.6 事故）。原始 then 信号留给
 *    `PlanLintOptions.reasonDefIdThenCard`（默认关、不建议开）。
 *    门控 `PlanLintOptions.reasonDefId`，**缺省 true**——与 ⑧⑨⑩ 同纪律：advisory
 *    finding、绝不进 hard issue、绝不阻断落盘。
 * ⑫ estimate 盲区（`estimate-blindspot`，2026-10-05，advisory）：**该写 estimate 却没写**的
 *    中段防守规则——`when` 命中 threat 族防守信号（`opp.threat.lethal == false` 显式写出，
 *    或引用 `burstReady`/`burstP`/`lethalP`/`maxDamage` 任一）且 `then` 是防守型
 *    （`switchActive`，或 `playCard` 指向料理/治疗牌：card-face 的 `food` tag 或字面量 `heal`）
 *    而 `when` 全文（含 anyOf 递归与 `$` 引用）**不含任何 `opp.estimate.*`** ⇒ 报一条 finding。
 *    取证 = 两侧 Round 4 报告（`output/opp-estimate-plan-ab-20261004/updated-chain/REPORT-shuizao.md`
 *    「## Round 4」§R4.3/§R4.4/§R4.8 第 5 条、`updated-chain-huosai/REPORT-huosai.md`
 *    「# Round 4」§R4.0/§R4.7）：四轮提示词加码把采用率钉在 0，而模型反复写出
 *    「`lethal == false` ∧ `burstReady` ⇒ 防守」的中段闸却**省略 estimate 腿**（教科书例 =
 *    shuizao r4s2 `global:36`：`burstReady == true ∧ ¬satied ∧ lethal == false` ⇒ 莲花酥
 *    333003，前件/后果都对、只少第 3 合取项）；`threat` 族是**纯板面/费用侧**上界，结构上
 *    不含对手手牌内容 ⇒ 本类把「合取项省略」变成起草期内可回注的机械 finding。
 *    与 ⑪ 的分工：⑪ = 写了 estimate 但 defId 错标；⑫ = 该写 estimate 但没写（零采用树上
 *    ⑫ 会命中，这是设计意图——它是起草期推动器，不是一致性校核）。
 *    豁免：`plan.context.opponent.kind` 为 `unknown_deck`（未注入对手牌表 ⇒ `opp.estimate.*`
 *    恒 undefined，结构上不可用）或缺失/未知形态 ⇒ 整类静默；`mirror` / `known_deck` 报。
 *    门控 `PlanLintOptions.estimateBlindspot`，**缺省 true**——与 ⑧⑨⑩⑪ 同纪律：advisory
 *    finding、绝不进 hard issue、绝不阻断落盘。
 * ⑬ estimate 腿真 0（`estimate-leg-true-zero`，2026-10-05，advisory）：**写了 estimate 腿、
 *    但那条腿在注入的对手牌表上结构性地恒 0** ⇒ 该比较永假（顶层合取项 ⇒ 整条规则死规则）。
 *    取证 = `output/opp-estimate-plan-ab-20261004/updated-chain-huosai/REPORT-huosai.md`
 *    「# Round 5」§R5.5：r5s2 写 `opp.estimate.response.burst >= 0.3`，而对手（水早）牌表的
 *    burst 桶 = **真 0**（0 张直充牌）——trace 全量 1,061/1,061 条恒 0、批次实测 **0/352 命中**
 *    = 结构性死规则（同批 r5s1 的 `holdP.311303` 正确、命中 124 次）。
 *    判据（三支，见 `trueZeroReasonOf`；真值全部静态可得，零成本、零假阳面——真 0 是构造性
 *    事实不是估计）：`when` 内（anyOf 递归）引用
 *    ① `opp.estimate.response.<bucket>` 且比较方向要求 > 0、而该桶 ∩ 对手牌表 = 空集
 *       （桶 = 全局回应组 ∩ 牌表，见 `opp-estimate.ts` 的 `bucketOf`）；
 *    ② `opp.estimate.remaining.<cat>` 要求 > 0、而对手牌表该类别 0 张；
 *    ③ `opp.estimate.holdP.<defId>` 要求 > 0、而该 defId 不在对手牌表。
 *    牌表来源 = `plan.context.opponent`（`known_deck` = 对手 deckCode / `mirror` = 己方
 *    deckCode）经 `DEFAULT_ASSETS_MANAGER.decode`（= `staticDecode`，纯本地静态数据）；
 *    `unknown_deck` / 缺失 / 解码失败 ⇒ 无真值不判（整类静默）。
 *    桶与类别 → defId 集合的口径与 `opp-estimate.ts` **同一来源**（`buildKeyResponseCardDefinitionIds`
 *    / `classifyCardCategoryFromStaticPriors`，直接从 `learning/rl/static-priors.js` 进口）。
 *    与 ⑪⑫ 的分工：⑪ = 写了 estimate 但 defId 与 reason 的卡名不符；⑫ = 该写 estimate 却没写；
 *    **⑬ = 写了 estimate 腿但那条腿恒假**（三者互不重叠，可同时命中同一棵树的不同规则）。
 *    门控 `PlanLintOptions.estimateLegTrueZero`，**缺省 true**——与 ⑧⑨⑩⑪⑫ 同纪律：advisory
 *    finding、绝不进 hard issue、绝不阻断落盘。
 * ⑭ 打出时机（`kind="play-timing"`，2026-10-20，advisory、**需 ctx.cardFace + ctx.cardKindOf**）：
 *    「事件牌规则没写时机闸」的作者侧推动器（提案 §6 P2：
 *    `docs/records/proposed/feature/2026-10-20-late-play-zero-value-detection.md`；
 *    取证 = late-play 检测器在 345 个 playCard 点上的 B₁/C₁ 读数与逐规则 Top）。
 *    判据三条腿全命中才报：① `then.action_case=="playCard"` 且 `card_def_id` 是数字；
 *    ② 该牌**引擎类型 = eventCard**（非持续物；`support`/`equipment` 一律不报——回合末把
 *    余骰打成持续物是合法打法，提案 §1 的合法反例列）；③ `when` 里没有任何时机感知原子
 *    （封闭词表 `TIMING_AWARE_FIELD_PATTERNS`，逐条对齐 `fields.ts` 的实际字段）。
 *    设计约束（§9 教训条款「字段给了 ≠ 会被用」）：本类**不新增字段**，只校核既有字段
 *    的**用法**；文案主体是机械 lint，提示词侧只留一段极短纪律（author-system.md 的
 *    `# Play-timing discipline`）。
 * ⑮ 能量可行性（`kind="energy-feasibility"`，2026-11-03 P0-3，advisory、**需 ctx.cardFace**）：
 *    「第 R 回合开大」规则的两条保守核算——① 技能侧能量上限低于规则要求（算式进文案）；
 *    ② 规则声明了第 R 回合（或 R 前）开爆发，却没有任何 round 有界的前置攒能 useSkill 规则。
 *    判据与边界见 `energyFeasibilityFindings` 的类注释；**不宣称**能证明实际可行，
 *    也不宣称反之不可能（静态核算只读计划声明与卡面事实）。
 * ⑯ 角色职责（`kind="roles"`，2026-11-03 P1-4，advisory、**需 roles 段；装备/技能腿另需
 *    ctx.cardFace / ctx.cardKindOf**）：
 *    ① opening 归属——`roles.opening` 声明的开局位必须覆盖全部 `opening.chooseActive`
 *       条目（静态无法求值 when，每条都可能首中）；
 *    ② 装备目标——`roles.carry` 声明后，所有装备 playCard 规则的数字 target 必须落在
 *       carry 里；`roles.equipment` 的每条声明必须有规则兑现；
 *    ③ 分回合技能链——每步必须有 useSkill 规则兑现，并通过 ⑮ 的同一套资源/时序核算
 *       （技能侧能量上界 + 前置攒能动作）；`roles.switchTriggers` 同样要求有 switchActive
 *       规则兑现，防止 roles 沦为旁路描述。
 *    无 `roles` 键（旧计划）⇒ 整类零 finding；判据与边界见 `rolesFindings` 的类注释。
 * ⑰ **回注分层与任务 8 精准修复**：`--evolution-v3` 只把明确的风格观测（P2/P3、
 *    同角色技能优先级阶梯及本来即声明 advisory 的检查）标成 `advisory`，不再把整类
 *    硬伤统一降级。下列合法形态按执行语义直接豁免，与 V3 开关无关：开局一次性路线锁、
 *    total + element+omni 联合预留骰闸、付费动作骰不足时穿透到 declareEnd、明确交棒与
 *    对手结束后 1–2 骰切人站位、3–5 骰主动早结束，以及时间/阶段/计划状态互斥的 split
 *    子规则。真实循环死锁、孤立 cost-over、普通恒真遮蔽和无条件切残血仍 blocking。
 *    同源相邻且 when/then 完全重叠的 split 子规则始终只产 `split-rule-overlap`
 *    非阻断提示。P2 克隆键缺省纳入 `sets`/`setsTurn`，不同旗标副作用不再并族。
 * 全部为 finding 级提示，不影响 validateGamePlan 的 ok 判定；不重复 validate 的
 * 存在性检查（lint 只做数值一致性）。message 进 LLM 回注/提示，统一英文。
 *
 * F4（anyOf 析取组）的 v1 策略——**不报错也不误判**，两类处理分开：
 * - ①② 链级条件包含/重复：clause 键把**整组序列化成一个不透明元素**
 *   （`anyOf(<成员键排序 join>|)`），组内成员不参与逐字段比较。这样含 anyOf 的规则
 *   既不会被误判成"恒真规则"（condSet 为空会触发 ① 的 `size===0 && size===0` 分支），
 *   也不会被误判成同键重复；集合包含判定在"组是不可分割的整体"这一近似下仍保守成立；
 * - ③ 同字段矛盾 / ④ 卡面数值（骰子闸、HP 阈值、技能持有者推导、damage_min 归属）：
 *   这些检查必须**逐字段**读条件，无法理解析取 → 整组跳过（不产出 finding）。
 *   宁可漏报也不把组内成员当独立闸判定（否则会产出必然错误的 finding）。
 */

import { attachmentCostModsOf, type CardFaceCost, type CardFaceDef, type CardFaceTable } from "./card-face-table.js"
// ⑬ 的对手牌表真值面：deckCode 解码（= staticDecode，纯本地静态数据，零网络）——与
// `cli/evidence-extract.ts` 的 DEFAULT_ASSETS_MANAGER 同一通道。
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
// ⑬ 的桶/类别口径与 opp-estimate.ts **同一来源**（推导器与 lint 不得各判一套）
import { buildKeyResponseCardDefinitionIds, classifyCardCategoryFromStaticPriors } from "../../learning/rl/static-priors.js"
import { ESTIMATE_CATEGORIES, RESPONSE_BUCKETS, type ResponseBucketName } from "./opp-estimate.js"
import { collectPlanPatternStats, probeFlagLatches, probeSequenceChains, type PlanPatternCode } from "./pattern-stats.js"
import { collectMeshStatics, sequenceRefsOf, summarizeMeshStatics } from "./mesh-stats.js"
// ⑩(e)/(f) 的稀缺判据与 `script-skeleton.ts` **同一来源**（推导器与 lint 不得各判一套）
import { scarceFieldKeysOfConditions, scarceFieldKeysOfSteps } from "./script-skeleton.js"
import type { ActionSpecV1, DecisionRuleV1, GamePlanV1, SimpleWhenConditionV1, WhenConditionV1 } from "./game-plan-v1.js"
import { isAnyOfWhenCondition, simpleWhenConditions } from "./game-plan-v1.js"
import type { ScriptStepV2 } from "./game-plan-v2.js"

export type PlanLintKind = "chain" | "contradiction" | "card-face" | "repetition" | "sequence" | "mesh" | "reason-immediacy" | "tuning" | "script" | "reason-defid" | "estimate-blindspot" | "estimate-leg-true-zero" | "play-timing" | "energy-feasibility" | "roles" | "reachability"

/**
 * V3 回注分层的降级原因（**仅** `PlanLintOptions.evolutionV3 === true` 时写入
 * `PlanLintFinding.advisoryReason`；见文件头 ⑰）。七个取值与 ⑰ 的七类一一对应，
 * 用于统计分桶（`lintAdvisoryCounts`）与回注分层判定（`isAdvisoryLintFinding`）。
 */
export type PlanLintAdvisoryReason =
  /** ⑥f 判据 B：`sets` 旗标只写不复位（一次性路线分叉锁是设计意图） */
  | "flag-latch"
  /** P4b：同规则 ≥2 个 dice 闸（联合预留骰闸，如 total>=5 ∧ electro+omni>=3） */
  | "double-dice-gate"
  /** ④ over 分支：闸值高于卡面费（骰子留给后续动作，语义成立） */
  | "cost-over"
  /** ① / ①b：空 `when` + 付费动作（useSkill / 付费 playCard）+ 同链后续有 `declareEnd` */
  | "paid-skill-empty-when"
  /** P2：克隆家族（一角色/一卡一条，状态机显式锚定的合法形态） */
  | "clone-family"
  /** P3：id 自冗余（`self.active.defId` 显式锚定角色/手牌） */
  | "id-redundancy"
  /** reachability：主动换人缺 HP 下限（交棒血线） */
  | "switch-hp-floor"
  /** ①：同 `when`（非空、完全相同）而 `then` 指同角色两个**不同**显式 `skill_def_id`（技能优先级阶梯） */
  | "skill-priority-pair"
  /** split_rule 的同源相邻子规则仍完全重叠；只提示，不阻断 */
  | "split-rule-overlap"

/** ⑰ 的全部降级原因（升序固定；统计与测试共用同一枚举） */
export const PLAN_LINT_ADVISORY_REASONS: readonly PlanLintAdvisoryReason[] = [
  "flag-latch",
  "double-dice-gate",
  "cost-over",
  "paid-skill-empty-when",
  "clone-family",
  "id-redundancy",
  "switch-hp-floor",
  "skill-priority-pair",
  "split-rule-overlap",
]

export interface PlanLintFinding {
  kind: PlanLintKind
  path: string
  message: string
  /**
   * V3 回注分层标记（**仅** `evolutionV3` 打开时出现）：`true` = 风格观测，只进统计
   * （`lintFindings` / counters / 落盘留痕），**不进回注行、不消耗 `--repair`**。
   * 关闭时该键**不写入** ⇒ finding 对象与改动前逐字节一致（见文件头 ⑰）。
   */
  advisory?: true
  /** 降级原因（与 `advisory === true` 同时出现；统计分桶用） */
  advisoryReason?: PlanLintAdvisoryReason
}

/** 卡面校核上下文；缺省（undefined）时只跑 ①②③⑤ 类检查（⑤ 重复模式不需要 ctx） */
export interface PlanLintContext {
  /** @gi-tcg/data 源码事实表（费用/HP/基础伤害唯一真值源，纯本地扫描） */
  cardFace?: CardFaceTable
  /**
   * 己方牌表（可选）：用于 then.skill_def_id 的存在性校核（必须属于己方任一角色
   * 的技能）。缺省时跳过该校核（不误报）。
   */
  deck?: { characters: readonly number[] }
  /**
   * ⑭ 打出时机的**卡类真值面**（2026-10-20；可选）：`defId → 引擎权威卡类`，取值域 =
   * `getData(gv).entities.get(defId)?.type`（`eventCard` / `support` / `equipment` /
   * `character` / `summon` / `status` …），查不到回 `null`/`undefined`。
   *
   * 为什么必须由调用方注入、不在本文件判定：卡面事实表（`ctx.cardFace`）的 `kind` 对
   * 牌组卡**恒为 "card"**（见 card-face-table.ts 的 `CardFaceEffectKind` 头注），`creates`
   * 只是「打出后生成什么」的静态扫描派生位——它认得出带 `.support()` / `.weapon()` 链的
   * 牌，但**漏**掉写在角色文件里或链式写法未被扫描到的支援/装备（v6.6.0 实测 9 张支援 +
   * 4 张装备 `creates` 为空）。用 `creates` 反推「是事件牌」会把这 13 张持续物误报成晚打。
   *
   * 判据源与 `scripts/analysis/late-play/feasibility.ts` 的 `cardKind`（同一读数的分母口径）
   * **同一来源** ⇒「检测器量到的点」与「lint 报的规则」口径一致。
   * 缺省（未注入）⇒ ⑭ 整类静默（宁漏不误判，与 ④⑧ 的降级态同纪律）。
   */
  cardKindOf?: (defId: number) => string | null | undefined
}

/** 单个原子条件的子句键 */
function simpleCondKey(c: SimpleWhenConditionV1): string {
  if (c === null || typeof c !== "object") return "invalid-condition"
  const field = typeof c.field === "string" ? c.field : "invalid-field"
  const op = typeof c.op === "string" ? c.op : "invalid-op"
  return `${field}|${op}|${String(c.value)}`
}

/**
 * when 项的 clause 键：原子条件 = `field|op|value`；anyOf 组 = 整组序列化成一个
 * 不透明元素（成员键排序后 join，保证同组成员顺序不同仍同键）。见文件头 F4 策略。
 */
function condKey(c: WhenConditionV1): string {
  if (isAnyOfWhenCondition(c)) {
    if (!Array.isArray(c.anyOf)) return "invalid-anyOf"
    return `anyOf(${c.anyOf.map(simpleCondKey).sort().join("|")})`
  }
  return simpleCondKey(c)
}

function condSet(when: WhenConditionV1[] | undefined): Set<string> {
  return new Set((Array.isArray(when) ? when : []).map(condKey))
}

/**
 * 两条规则的顶层合取是否构造性互斥。split_rule 常用 round / phase / plan.flag 的
 *  disjoint 条件替换一条规则；这种分支不可能同时成立，不能按 when 的集合包含关系
 *  报遮蔽。anyOf 仍按不透明组处理，只有顶层原子能给出确定证明时才返回 true。
 */
function mutuallyExclusiveAtoms(left: readonly SimpleWhenConditionV1[], right: readonly SimpleWhenConditionV1[]): boolean {
  const leftFields = new Set(left.map((c) => c.field))
  const fields = [...new Set(right.map((c) => c.field).filter((field) => leftFields.has(field)))].sort()
  for (const field of fields) {
    const group = [...left, ...right].filter((c) => c.field === field)
    if (contradictionInGroup(group) !== null) return true
    for (const eq of group.filter((c) => c.op === "==")) {
      if (group.some((c) => c.op === "!=" && c.value === eq.value)) return true
    }
  }
  return false
}

function mutuallyExclusiveWhen(a: readonly WhenConditionV1[] | undefined, b: readonly WhenConditionV1[] | undefined): boolean {
  return mutuallyExclusiveAtoms(validSimpleWhenConditions(a), validSimpleWhenConditions(b))
}

/** P2 的分裂豁免只看时间/阶段/计划状态；角色或卡牌 defId 不同仍是正常克隆家族信号。 */
function mutuallyExclusiveSplitWhen(a: readonly WhenConditionV1[] | undefined, b: readonly WhenConditionV1[] | undefined): boolean {
  const splitField = (field: string): boolean => field === "round" || field === "phase" || field.startsWith("phase.") || /^plan\.(flag|turnFlag)\./.test(field)
  return mutuallyExclusiveAtoms(
    validSimpleWhenConditions(a).filter((c) => splitField(c.field)),
    validSimpleWhenConditions(b).filter((c) => splitField(c.field)),
  )
}

function validSimpleWhenConditions(when: readonly WhenConditionV1[] | undefined): SimpleWhenConditionV1[] {
  return simpleWhenConditions(Array.isArray(when) ? when : []).filter((c) =>
    c !== null && typeof c === "object" && typeof c.field === "string" && typeof c.op === "string",
  )
}

/** 数值提取：仅纯数字（$field 动态引用无法静态判定，跳过） */
function numeric(cond: SimpleWhenConditionV1): number | null {
  if (typeof cond.value === "number") return cond.value
  if (typeof cond.value === "string" && cond.value !== "" && !cond.value.startsWith("$") && !Number.isNaN(Number(cond.value))) {
    return Number(cond.value)
  }
  return null
}

/** 同字段条件组内矛盾检测；返回矛盾描述或 null */
function contradictionInGroup(conds: SimpleWhenConditionV1[]): string | null {
  const eqs = new Set<string>()
  let lo: { v: number; strict: boolean } | null = null
  let hi: { v: number; strict: boolean } | null = null
  let hasNumeric = false
  for (const c of conds) {
    const v = numeric(c)
    if (v === null) continue
    hasNumeric = true
    switch (c.op) {
      case "==": eqs.add(String(v)); break
      case "!=": break // 与区间约束不构成静态矛盾
      case "<=": hi = mergeHi(hi, { v, strict: false }); break
      case "<": hi = mergeHi(hi, { v, strict: true }); break
      case ">=": lo = mergeLo(lo, { v, strict: false }); break
      case ">": lo = mergeLo(lo, { v, strict: true }); break
    }
  }
  if (eqs.size > 1) return `multiple == values on the same field are mutually exclusive (${[...eqs].join(" vs ")})`
  if (hasNumeric && eqs.size === 1) {
    const v = Number([...eqs][0])
    if (hi && (v > hi.v || (v === hi.v && hi.strict))) return `== ${v} contradicts ${hi.strict ? "<" : "<="} ${hi.v}`
    if (lo && (v < lo.v || (v === lo.v && lo.strict))) return `== ${v} contradicts ${lo.strict ? ">" : ">="} ${lo.v}`
    return null
  }
  if (lo && hi) {
    if (lo.v > hi.v) return `empty range: > ${lo.v} and < ${hi.v}`
    if (lo.v === hi.v && (lo.strict || hi.strict)) return `empty range: ${lo.strict ? ">" : ">="} ${lo.v} and ${hi.strict ? "<" : "<="} ${hi.v}`
  }
  // 字符串/布尔的 == 互斥
  const strEqs = conds.filter((c) => c.op === "==" && numeric(c) === null && !(typeof c.value === "string" && c.value.startsWith("$")))
  const strVals = new Set(strEqs.map((c) => String(c.value)))
  if (strVals.size > 1) return `multiple == values on the same field are mutually exclusive (${[...strVals].join(" vs ")})`
  return null
}

function mergeLo(a: { v: number; strict: boolean } | null, b: { v: number; strict: boolean }): { v: number; strict: boolean } {
  if (!a) return b
  if (a.v !== b.v) return a.v > b.v ? a : b
  return { v: a.v, strict: a.strict || b.strict }
}

function mergeHi(a: { v: number; strict: boolean } | null, b: { v: number; strict: boolean }): { v: number; strict: boolean } {
  if (!a) return b
  if (a.v !== b.v) return a.v < b.v ? a : b
  return { v: a.v, strict: a.strict || b.strict }
}

interface ChainRef {
  path: string
  scope: "phase" | "global"
  rules: DecisionRuleV1[]
}

function chainsOf(plan: GamePlanV1): ChainRef[] {
  const out: ChainRef[] = [{ path: "rules", scope: "global", rules: plan.rules ?? [] }]
  ;(plan.phases ?? []).forEach((p, i) => out.push({ path: `phases[${i}].rules`, scope: "phase", rules: p.rules ?? [] }))
  return out
}

/** 遮蔽配对单元：规则 + finding 定位键（原数组下标）+ 作用域 */
interface ShadowRuleRef {
  rule: DecisionRuleV1
  /** finding 定位键（`rules[3]` / `phases[0].rules[2]`，**原数组下标**——模型按 JSON 定位） */
  ref: string
  scope: "phase" | "global"
}

/**
 * F3：按**执行序**排列（priority 升序、同 priority 保原序）。
 * 与执行期 rule-chain.ts `combinedChain` 的稳定排序同一口径；validate 不要求数组
 * 有序，故配对前必须重排，否则遮蔽方向会报反。
 */
function executionOrder(refs: readonly ShadowRuleRef[]): ShadowRuleRef[] {
  return refs
    .map((x, order) => ({ x, order }))
    .sort((a, b) => a.x.rule.priority - b.x.rule.priority || a.order - b.order)
    .map((y) => y.x)
}

/** 单作用域链的配对单元（ref = 原数组下标；scope = 该链作用域） */
function shadowRefsOf(chain: ChainRef): ShadowRuleRef[] {
  return chain.rules.map((rule, i) => ({ rule, ref: `${chain.path}[${i}]`, scope: chain.scope }))
}

/**
 * 单对（执行序早位 a、晚位 b）的遮蔽判定；不构成遮蔽返回 null。
 *
 * `crossScope` = F4 模式：只判「早位 global ⊆ 晚位 phase」的跨 scope 单向遮蔽
 * （见 `crossScopeShadowFindings`），措辞为 review 风格（不自动判死）。
 * 同 scope 模式 = 现有 ①② 三条判据（双恒真 / 完全重复 / 真包含）。
 */
function shadowFindingOf(a: ShadowRuleRef, b: ShadowRuleRef, ca: Set<string>, cb: Set<string>, crossScope: boolean): PlanLintFinding | null {
  if (mutuallyExclusiveWhen(a.rule.when, b.rule.when)) return null
  const bothEmpty = ca.size === 0 && cb.size === 0
  const identical = ca.size > 0 && ca.size === cb.size && [...ca].every((k) => cb.has(k))
  const nonEmptySubset = ca.size > 0 && [...ca].every((k) => cb.has(k))
  // ① preview 优先级阶梯豁免（2026-12-05）：同 scope 与跨 scope 两条口径共用同一判据——
  // 早位是「斩杀优先」且晚位是另一个动作 ⇒ 晚位在预演不成立时照常可达，不是死规则信号。
  if (previewFilteredPriorityLadder(a, b)) return null
  if (crossScope) {
    // 保守口径：早位必须是 global、晚位必须是 phase（反向由调用方过滤）
    if (a.scope !== "global" || b.scope !== "phase") return null
    // `⊆` 含**空集**（早位恒真 ⊆ 任何晚位 when）：这是最强的一类跨 scope 遮蔽——global
    // 恒真规则一旦排在 phase 规则之前，该 phase 规则在自身阶段内恒不可达（除非恒真规则的
    // then 自己 miss）。① 的同 scope 口径**不报**「空 ⊂ 非空」（见 pattern-stats P1b 注释），
    // 故此处必须单列，否则 d1 那类「链中段一条无条件 useSkill 规则」对 phase 规则的遮蔽
    // 仍无机械信号（判据 A 只从恒真规则自身视角提示）。
    if (![...ca].every((k) => cb.has(k))) return null
    const relation = bothEmpty
      ? `when of ${a.ref} is always-true and so is this phase rule's when`
      : ca.size === 0
        ? `when of ${a.ref} is always-true (empty when) while this phase rule requires conditions`
        : identical
          ? `when of ${a.ref} is identical to this phase rule's when`
          : `condition inclusion: when of ${a.ref} (priority ${a.rule.priority}) ⊆ when of this phase rule`
    return {
      kind: "chain",
      path: b.ref,
      message: `cross-scope shadowing — ${relation}; while this phase is active the global rule is evaluated first, so this rule is only reachable after its thenMiss — review the intended precedence between the global rule and this phase rule (warning, not necessarily an error)`,
    }
  }
  if (bothEmpty) {
    return {
      kind: "chain",
      path: b.ref,
      message: `when is always-true for both this rule and ${a.ref} — ${b.ref} is only reachable after its thenMiss; confirm this fallback chain is intentional`,
    }
  }
  if (identical) {
    return {
      kind: "chain",
      path: b.ref,
      message: `when is identical to ${a.ref} (priority ${a.rule.priority}; this rule has priority ${b.rule.priority}) — only reachable after its thenMiss`,
    }
  }
  if (nonEmptySubset) {
    return {
      kind: "chain",
      path: b.ref,
      message: `condition inclusion: when of ${a.ref} (priority ${a.rule.priority}) ⊆ when of this rule — this rule is only reachable after that rule's thenMiss; confirm the fallback chain is intentional`,
    }
  }
  return null
}

/**
 * F4：跨 scope 遮蔽（global 早位 × 该 phase 晚位）。
 *
 * 执行期每个 layer 的层内链 = 「命中该 layer 的 phase 规则 + 该 layer 的 global 规则」
 * 按 priority 稳定排序（rule-chain.ts combinedChain：phase 规则前置，故同 priority 时
 * phase 规则在前）。① 分链独立配对看不到 global↔phase 的遮蔽，这里对每个 phase 构造
 * 该组合链再配对；只报跨 scope 且早位是 global 的单向包含（见 shadowFindingOf 的
 * crossScope 分支），同 scope 对留给 ①（避免同一事实两条 finding）。
 *
 * 静态无法知道哪个 phase 会被选为命中阶段（`phases.find()` 首个 when 全真者），故
 * 每条 finding 都按「该 phase 命中时」的假想链给 review 级提示，不阻断、不判死。
 */
function crossScopeShadowFindings(plan: GamePlanV1): PlanLintFinding[] {
  const out: PlanLintFinding[] = []
  const globalRefs: ShadowRuleRef[] = (plan.rules ?? []).map((rule, i) => ({ rule, ref: `rules[${i}]`, scope: "global" }))
  ;(plan.phases ?? []).forEach((p, k) => {
    const phaseRefs: ShadowRuleRef[] = (p.rules ?? []).map((rule, i) => ({ rule, ref: `phases[${k}].rules[${i}]`, scope: "phase" }))
    // 执行序 = phase 规则前置 + global 规则，按 priority 稳定排序（rule-chain.ts 同口径）
    const ordered = executionOrder([...phaseRefs, ...globalRefs])
    const condSets = ordered.map((x) => condSet(x.rule.when))
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const f = shadowFindingOf(ordered[i], ordered[j], condSets[i], condSets[j], true)
        if (f) out.push(f)
      }
    }
  })
  return out
}

/**
 * 构造性恒真谓词白名单（判据 A，**从严、宁漏不误判**）：
 * - `round >= 1`（`>` 时为 `> 0`）：core 在 initActives 末尾 `stepRound` 之后才进
 *   roll/action/end，而计划规则链只在动作决策点求值（plan-player-io）⇒ 求值点恒有
 *   `roundNumber >= 1`；
 * - `self.aliveCount` / `opponent.aliveCount` `>= 1`（`>` 时为 `> 0`）：一方角色全灭即
 *   `setWinner` 结束对局，任何决策点两侧都至少 1 名存活角色。
 * 其余谓词（`== true` 形态、`$` 动态引用、其它字段的极值形态）静态无法机械证明恒真，
 * 一律不算——含 anyOf 组的规则也整条不算（析取不参与恒真判定）。
 */
function isTautologicalPredicate(c: SimpleWhenConditionV1): boolean {
  const v = numeric(c)
  if (v === null) return false
  if (c.field !== "round" && c.field !== "self.aliveCount" && c.field !== "opponent.aliveCount") return false
  if (c.op === ">=") return v <= 1
  if (c.op === ">") return v <= 0
  return false
}

/**
 * 判据 A：该规则是否为恒真闸。是则返回谓词渲染（`"empty when"` / `"round >= 1"`），
 * 否则 null。`when` 缺省或空数组 = 恒真（validate 语义：恒真规则）。
 */
function tautologicalGateOf(when: readonly WhenConditionV1[] | undefined): string | null {
  if (when !== undefined && !Array.isArray(when)) return null
  const conds = when ?? []
  if (conds.length === 0) return "empty when"
  const parts: string[] = []
  for (const c of conds) {
    if (c === null || typeof c !== "object" || isAnyOfWhenCondition(c)) return null
    if (typeof c.field !== "string" || typeof c.op !== "string" || !isTautologicalPredicate(c)) return null
    parts.push(`${c.field} ${c.op} ${String(c.value)}`)
  }
  return parts.join(" and ")
}

// ── ⑰ V3 回注分层的机械判据（2026-12-04；只在 evolutionV3 打开时被调用）────────

/** ⑰ 的降级标签（拼接进 finding；`advisory` + 原因成对出现，见 PlanLintFinding） */
function advisoryTagOf(reason: PlanLintAdvisoryReason): { advisory: true; advisoryReason: PlanLintAdvisoryReason } {
  return { advisory: true, advisoryReason: reason }
}

/** when 是否为空/缺省（v1 语义 = 恒真；非数组形态不算，交给 `lintShapeFinding`） */
function isEmptyWhen(when: readonly WhenConditionV1[] | undefined): boolean {
  return when === undefined || (Array.isArray(when) && when.length === 0)
}

/**
 * ⑰④ 的事实腿：该 `then` 是否为**付费动作**——即骰子不足时引擎不产候选，规则自动穿透到
 * 后续规则（`declareEnd` 是免费动作，恒有候选）。
 *
 * - `useSkill`：**结构性付费**。任何技能都要付骰（`@gi-tcg/data` v6.3.0/v6.6.0 的全量技能表
 *   实测零 0 费技能；普攻 2–3、战技 3、爆发 3+能量），故不必查表即可判定——这也覆盖
 *   「空 when + 只写 `skill_type`」时持有者推不出、`useSkillFaceOf` 返回 null 的形态
 *   （人工样例 p14 正是此形态）。
 * - `playCard`：牌面 0 费事件牌存在（真恒真 ⇒ 必须保留回注），故一律查 `cardFace` 事实表；
 *   表缺失/查不到 ⇒ **不判**（宁漏不误判，与 ④⑧ 的降级态同纪律）。
 * - 其余 `action_case`（`declareEnd` / `elementalTuning` / `switchActive`）不在本判据内。
 */
function isPaidActionOf(then: ActionSpecV1 | undefined, ctx?: PlanLintContext): boolean {
  if (then === undefined || then === null) return false
  if (then.action_case === "useSkill") return true
  if (then.action_case === "playCard" && typeof then.card_def_id === "number") {
    if (ctx === undefined) return false
    const costs = cardCostsOf(then.card_def_id, ctx)
    return costs !== null && costs.diceTotal > 0
  }
  return false
}

/**
 * preview 硬过滤（`kills: true` / `damage_min`）的 `then`：该规则只在**那一拍存在满足
 * 预演条件的候选**时命中（判据与 `action-match.ts` 的 `candidateMatchesSpec` 同源）。
 *
 * 对 lint 的意义：`when` 恒真 ≠ 规则恒真——过滤失败时引擎不产候选，规则自动穿透到
 * 后续规则（`thenMiss` 分类记 `preview-filtered`，属良性/预期）。因此这类规则**不能**
 * 报成「恒真闸吞掉其后一切规则」（①b 的伪遮蔽），也不是链级的无条件遮蔽。
 */
function isPreviewFilteredThen(then: ActionSpecV1 | undefined): boolean {
  return then !== undefined && then !== null && (then.kills === true || typeof then.damage_min === "number")
}

/** 结构稳定序列化（键排序）——仅供遮蔽判据比较「是不是同一个 then」，不进产物、不做哈希 */
function stableJsonOf(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(stableJsonOf).join(",")}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableJsonOf(obj[k])}`).join(",")}}`
}

/**
 * split_rule 的重叠子规则提示采用窄判据：执行序相邻、同一非空 reason（同源）、
 * 完全相同的 then 与 when。优先级本身不能让两份相同动作产生不同结果；该形态只给
 * 非阻断提示。普通重复规则通常具有不同 reason，仍走原有 blocking 链检查。
 */
function isSameSourceOverlappingRule(a: DecisionRuleV1, b: DecisionRuleV1): boolean {
  if (typeof a.reason !== "string" || typeof b.reason !== "string") return false
  const reason = a.reason.trim()
  if (reason.length === 0 || reason !== b.reason.trim()) return false
  if (stableJsonOf(a.then) !== stableJsonOf(b.then)) return false
  const ca = condSet(a.when)
  const cb = condSet(b.when)
  return ca.size === cb.size && [...ca].every((k) => cb.has(k))
}

function isOverlappingSplitPair(a: ShadowRuleRef, b: ShadowRuleRef): boolean {
  return isSameSourceOverlappingRule(a.rule, b.rule)
}

function splitOverlapFindingOf(a: ShadowRuleRef, b: ShadowRuleRef): PlanLintFinding {
  return {
    kind: "chain",
    path: b.ref,
    message: `split-rule overlap — adjacent sibling rules ${a.ref} and ${b.ref} share the same source reason, when and then (priorities ${a.rule.priority} / ${b.rule.priority}); their temporal/state conditions fully overlap and priority alone does not distinguish the outcome — tighten the split conditions or remove the redundant child`,
    ...advisoryTagOf("split-rule-overlap"),
  }
}

/** 意图局部链不参与普通 chain 扫描；这里只补 split 同源重叠提示，不扩大其它检查面。 */
function intentSplitOverlapFindings(plan: GamePlanV1): PlanLintFinding[] {
  const intents = (plan as unknown as { intents?: Array<{ rules?: DecisionRuleV1[] }> }).intents ?? []
  const out: PlanLintFinding[] = []
  intents.forEach((intent, k) => {
    const refs = executionOrder((intent.rules ?? []).map((rule, i) => ({ rule, ref: `intents[${k}].rules[${i}]`, scope: "global" as const })))
    for (let i = 0; i + 1 < refs.length; i++) {
      if (isOverlappingSplitPair(refs[i], refs[i + 1])) out.push(splitOverlapFindingOf(refs[i], refs[i + 1]))
    }
  })
  return out
}

function isSameSourceOverlapFamily(rules: readonly DecisionRuleV1[]): boolean {
  return rules.length >= 2 && rules.every((a, i) => rules.slice(i + 1).every((b) => isSameSourceOverlappingRule(a, b)))
}

/**
 * ① 的 **preview 优先级阶梯豁免**（2026-12-05；证据 = `v3-me-mental-live-20261205041557-29f25e`
 * 的 attempt-1 T4/T7 公开 feedback：两条 `condition inclusion: when of rules[1] (priority 100) ⊆ …`）。
 *
 * 形态：早位规则 `then` 带 preview 硬过滤（`kills: true` / `damage_min`），晚位规则是
 * **另一个动作**（不同 `action_case` / 技能 / 卡）。这正是「能斩杀先斩杀，否则走正常线」的
 * 优先级阶梯：预演过滤只在「这一拍存在达标候选」时成立，不满足时早位不产候选、晚位照常
 * 命中（`thenMiss` 记 `preview-filtered`，见 action-match.ts 的四分）——「晚位只在早位
 * thenMiss 后可达」字面成立，但**不是死规则信号**；按遮蔽回注只会把作者推回「加冗余
 * HP/伤害闸」或「删掉斩杀规则」的改写，白耗 `--repair` / COR 预算。
 *
 * 保留（返回 false ⇒ 继续按原判据报）：
 * - 两侧 `then` **完全相同**（同过滤 + 同动作）：重叠区恒被早位吃掉、且两侧同过滤同时落空，
 *   属**能证明的必然遮蔽**（真重复）；
 * - 早位不带宽过滤（普通付费技能等）：既有判据不动（⑰④ 另行处理空 when + declareEnd）。
 */
function previewFilteredPriorityLadder(a: ShadowRuleRef, b: ShadowRuleRef): boolean {
  if (!isPreviewFilteredThen(a.rule.then)) return false
  return stableJsonOf(a.rule.then) !== stableJsonOf(b.rule.then)
}

/**
 * ⑰④ 的配对判据（① 的链级配对）：执行序早位「空 when + 付费动作」、晚位 `declareEnd`。
 * 命中 ⇒ ① 的"早位遮蔽晚位"措辞对该对**不成立**（付费动作骰不足时不产候选，晚位仍可达）。
 */
function paidEmptyWhenBeforeDeclareEnd(early: ShadowRuleRef, late: ShadowRuleRef, ctx?: PlanLintContext): boolean {
  return isEmptyWhen(early.rule.when)
    && isPaidActionOf(early.rule.then, ctx)
    && late.rule.then?.action_case === "declareEnd"
}

/**
 * ⑰④ 的单规则判据（①b 的恒真闸）：该规则是「空 when + 付费动作」，且**执行序**里它之后
 * 还有 `declareEnd` 规则（人工样例 p14 在 p90 之前）。
 *
 * `refs` = 该链的执行序配对单元（与 ① 同一份 `executionOrder(shadowRefsOf(chain))`），
 * 保证"之后"按真实执行序而不是数组序判定。
 */
function paidEmptyWhenBeforeLaterDeclareEnd(refs: readonly ShadowRuleRef[], ref: string, ctx?: PlanLintContext): boolean {
  const at = refs.findIndex((x) => x.ref === ref)
  if (at < 0) return false
  const self = refs[at]
  if (!isEmptyWhen(self.rule.when) || !isPaidActionOf(self.rule.then, ctx)) return false
  return refs.slice(at + 1).some((x) => x.rule.then?.action_case === "declareEnd")
}

/**
 * ⑰⑧ 的配对判据（① 的链级配对）：**可解释的技能优先级阶梯**。
 *
 * 形态 = 同链两条规则的 `when` **完全相同**（非空），但 `then` 指向**同一角色**的两个
 * **不同**显式 `skill_def_id`（人工样例 = 重云 `1104` 的爆发 `11043`（priority 9）与
 * 元素战技 `11042`（priority 13）共用 `when: [self.active.defId == 1104]`）。
 *
 * 为什么不是死规则：`thenMiss` 的主因是**候选不可用**（能量不足开不出爆发、骰不够、
 * 本回合该技能已用尽），而两条规则付的是**不同技能**——先位技能不合法时后位技能确实
 * 会命中。这与「同 when + **同 then**」的真重复有本质差别：后者后位规则即便在先位
 * `thenMiss` 后可达，打的还是**同一个动作**，永远产不出新行为 ⇒ 必须继续回注。
 *
 * 收窄判据（任一不满足即**不**降级，宁漏不误判，避免一刀切）：
 * - 两侧 `when` 都非空且**完全相等**（真子集 / 空 when 属"条件不同"，各走 ① 与 ⑰④）；
 * - 两侧 `then.action_case` 都是 `useSkill`；
 * - 两侧都**显式写出数字** `skill_def_id`（只写 `skill_type` 的形态分辨不出具体技能，
 *   不判）；
 * - 两个 `skill_def_id` **不同**（相同 ⇒ 真重复，仍回注）；
 * - 两个技能**同持有者**（`floor(skill_def_id / 10)` 相等，与 P3 的 `self.active.defId`
 *   口径同源）：跨角色的技能在 `useSkill` 下根本不会成为候选，"不同"是错误而不是阶梯。
 * - `playCard` 的不同 `card_def_id` 对**不在**本判据内（卡的可支付性/持有性差异需另判）。
 */
function skillPriorityLadderOf(
  early: ShadowRuleRef,
  late: ShadowRuleRef,
  ca: ReadonlySet<string>,
  cb: ReadonlySet<string>,
): boolean {
  const a = early.rule.then
  const b = late.rule.then
  if (a === undefined || a === null || b === undefined || b === null) return false
  if (a.action_case !== "useSkill" || b.action_case !== "useSkill") return false
  if (typeof a.skill_def_id !== "number" || typeof b.skill_def_id !== "number") return false
  if (a.skill_def_id === b.skill_def_id) return false
  if (Math.floor(a.skill_def_id / 10) !== Math.floor(b.skill_def_id / 10)) return false
  // when 完全相同（非空）——与 shadowFindingOf 的 identical 分支同口径
  return ca.size > 0 && ca.size === cb.size && [...ca].every((k) => cb.has(k))
}

/**
 * lint 选项（2026-09-13，压缩提示词 A/B 控制臂；2026-09-15 增 sequence）。
 */
export interface PlanLintOptions {
  /**
   * **V3 回注分层**（2026-12-04，`--evolution-v3`；出证见文件头 ⑰）。
   *
   * `true` ⇒ 把「风格观测」类 finding 标记为 `advisory`（`advisoryReason` 记原因）：
   * 仍然产出、仍然进 `lintFindings`/counters/落盘留痕，但 **`lintIssueLines` 缺省不
   * 回注**、**`shouldFeedBackLint` 不认**（⇒ 不触发 `plan:author` / `plan:reflect`
   * 的打回重试，也不消耗 `--repair` 预算）；真实错误（矛盾 / under 费用 / 无效目标 /
   * 非恒真遮蔽 / 存在性）一律不带该标记，回注行为不变。
   *
   * 缺省 false 时通常不写 V3 的 `advisoryReason`；任务 8 的直接语义豁免与
   * `split-rule-overlap` 非阻断提示不受该开关控制。P2 克隆键缺省已包含
   * `sets`/`setsTurn`（见 `pattern-stats.ts` 的 `PatternStatsOptions`）。
   *
   * 该键由 CLI 的 `--evolution-v3` 注入（author / reflect 已接线；rewrite 尚未）。
   */
  evolutionV3?: boolean
  /**
   * 是否产出 ⑤ 重复模式 finding（默认 true）。
   * false = 压缩提示词控制臂（`--compression-prompt off`）：`collectPlanPatternStats`
   * 的纯函数计算保留（可离线复算），但 `lintPlan` 不把 repetition finding 交给调用方
   * ——因此既不进 draft/patch/final 的 LLM 回注（不触发重试），也不进 harness counters。
   */
  repetition?: boolean
  /**
   * 是否产出 ⑥ 旗标链 finding（默认 true）。
   * **与 `repetition` 独立**：`--compression-prompt off` 只关 ⑤（压缩改造增量），
   * 序列设施是表达力补丁（F1/F2）而非压缩文案，故该开关不动本类——本类的显式
   * `false` 只留给需要单独静默 sequence 探针的消费方（v1 无 CLI 旗标接线）。
   */
  sequence?: boolean
  /**
   * 是否产出 ⑦ 意图网 finding（默认 true；P3 新增）。
   * 同为表达力补丁（intent 层）而非压缩文案 ⇒ 不受 `--compression-prompt` 门控；
   * 显式 `false` 供测试/离线路径单独静默。
   */
  mesh?: boolean
  /**
   * 是否产出 ⑧ 理由层即时性 finding（默认 true；2026-09-21 新增）。
   * advisory 类（理由层幻觉校核），与压缩文案无关 ⇒ 不受 `--compression-prompt` 门控；
   * 显式 `false` 只留给需要单独静默本类的消费方（v1 无 CLI 旗标接线）。
   * 该类的**唯一开关**，绝不影响 validateGamePlan 的 ok 判定（lint 全家都不影响）。
   */
  reasonImmediacy?: boolean
  /**
   * 是否产出 ⑩ 意图脚本 finding（默认 true；2026-09-30 方案 B P2 新增）。
   * advisory 类（脚本尾部不可达 / 恒真 checkpoint 冗余），与压缩文案无关 ⇒ 不受
   * `--compression-prompt` 门控；显式 `false` 只留给需要单独静默本类的消费方。
   * 与 ⑧⑨ 同纪律：**绝不影响** validateGamePlan 的 ok 判定。
   */
  script?: boolean
  /**
   * 是否产出 ⑨ 调和弃牌 finding（默认 true；2026-09-29 新增）。
   * advisory 类（`then.discard` 的表达力缺口 + 弃掉自己链上要用的牌），与压缩文案
   * 无关 ⇒ 不受 `--compression-prompt` 门控；显式 `false` 只留给需要单独静默本类的
   * 消费方（v1 无 CLI 旗标接线）。与 ⑧ 同纪律：**绝不影响** validateGamePlan 的 ok 判定。
   */
  tuning?: boolean
  /**
   * 是否产出 ⑪ defId↔reason 一致性 finding（默认 true；2026-10-05 新增）。
   * advisory 类（reason 散文的卡名与机械引用的 defId 不符，取证见文件头 ⑪），与压缩
   * 文案无关 ⇒ 不受 `--compression-prompt` 门控；显式 `false` 只留给需要单独静默本类的
   * 消费方（v1 无 CLI 旗标接线）。与 ⑧⑨⑩ 同纪律：**绝不影响** validateGamePlan 的 ok 判定。
   *
   * 默认开（而非默认关）的理由与 ⑧⑨⑩ 一致：本类是**新增**校核面，缺省关等于既有
   * 起草路径永远看不到它——而它拦的正是「守错牌」这类静默事故；且判据是窄口径
   * （只读两个 defId 槽位 + 只认卡名全名/尾段别名），误报面远小于收益面。
   */
  reasonDefId?: boolean
  /**
   * 是否把 `then.card_def_id` 也当作 ⑪ 的**可单独成案的引用侧**（默认 **false**）。
   *
   * ⚠️ **默认关，且不建议打开**（2026-10-05 实测，见交付报告）：952 份真实归档计划
   * （1024 棵 GamePlan 树）里，把 then.card_def_id 当可成案侧会**额外**产出 84 条
   * finding（遍布 71 份计划），**全部**是"reason 用别的卡解释这次行动的语境"一类假阳
   * （例：then 打 332037 而 reason 说「触发老兵的容颜/逐影猎人的受伤效果」；then 打
   * 322025 而 reason 说「seeds 清洁工作」）。原因是**打出动作的语义**天然允许 reason 只
   * 描述语境与效果（不点名打出的那张牌），纯文本无法与"理由说的其实是另一张牌"区分。
   * 默认关 ⇒ 默认路径零假阳；本键只留给需要这条原始信号的取证/实验面（v1 无 CLI 接线）。
   * 无论开关如何，`then.card_def_id` **始终参与引用集**（排除出命中、且被 reason 命名时抑制
   * 报错）——事故现场的 333003 莲花酥正是靠这一点才没被列成"另一张卡"。
   */
  reasonDefIdThenCard?: boolean
  /**
   * 是否产出 ⑫ estimate 盲区 finding（默认 true；2026-10-05 新增）。
   *
   * advisory 类（「该写 `opp.estimate.*` 的中段防守闸没写」——起草期推动器，见文件头 ⑫），
   * 与压缩文案无关 ⇒ 不受 `--compression-prompt` 门控；显式 `false` 只留给需要单独静默
   * 本类的消费方（v1 无 CLI 旗标接线）。
   *
   * 默认开（而非默认关）的理由与 ⑧⑨⑩⑪ 一致、且本类**必须**默认开才有意义：它是设计
   * 意图上的「起草期推动器」——四轮提示词加码已把 `opp.estimate.*` 采用率钉在 0（两侧
   * Round 4 报告），文档面杠杆耗尽，唯一还没试过的通道就是让 lint 进 author 的 findings
   * 回注回路；缺省关等于该通道不存在。误报面由窄口径压制（只认 threat 族防守信号 ×
   * 防守型 then，且豁免 `unknown_deck`），且本类**本就期望在零采用树上命中**（不是一致性
   * 校核，不追求零命中）。
   * 与 ⑧⑨⑩⑪ 同纪律：**绝不影响** validateGamePlan 的 ok 判定。
   */
  estimateBlindspot?: boolean
  /**
   * 是否产出 ⑬ estimate 腿真 0 finding（默认 true；2026-10-05 新增）。
   *
   * advisory 类（estimate 合取项在**注入的对手牌表**上结构性地恒 0 ⇒ 该比较永假；顶层合取项
   * 则整条规则死），与压缩文案无关 ⇒ 不受 `--compression-prompt` 门控；显式 `false` 只留给
   * 需要单独静默本类的消费方（v1 无 CLI 旗标接线）。
   *
   * 默认开：判据是**构造性事实**（牌表 ∩ 全局回应组 = 空集 / 类别 0 张 / defId 不在牌表），
   * 不依赖任何估计量 ⇒ 零假阳面，缺省关只会让「写了但恒假的 estimate 腿」白占规则的合取位
   * （R5.5 实测：该形态的规则 352 局 0 命中，纯死规则）。与 ⑧–⑫ 同纪律：**绝不影响**
   * validateGamePlan 的 ok 判定。
   */
  estimateLegTrueZero?: boolean
  /**
   * 是否产出 ⑭ 打出时机 finding（默认 true；2026-10-20 新增）。
   *
   * advisory 类（「事件牌规则没写时机闸」——late-play 的**作者侧推动器**，见文件头 ⑭），
   * 与压缩文案无关 ⇒ 不受 `--compression-prompt` 门控；显式 `false` 只留给需要单独静默
   * 本类的消费方（v1 无 CLI 旗标接线）。
   *
   * 默认开：本类与 ⑫ 同性质（起草期推动器），缺省关等于该通道不存在；误报面由窄口径
   * 压制（只认引擎类型为 `eventCard` 的打出、且 when 里连一个时机感知原子都没有）。
   * 与 ⑧–⑬ 同纪律：**绝不影响** validateGamePlan 的 ok 判定。
   */
  playTiming?: boolean
  /**
   * 是否产出 ⑮ 能量可行性 finding（默认 true；2026-11-03 P0-3 新增）。
   *
   * advisory 类（「第 R 回合开大」规则的**技能侧能量上界不足** / **未声明前置攒能动作**），
   * 与压缩文案无关 ⇒ 不受 `--compression-prompt` 门控；显式 `false` 只留给需要单独静默
   * 本类的消费方（v1 无 CLI 旗标接线）。
   *
   * 默认开：与 ⑫⑭ 同性质（起草期推动器）；误报面由窄口径压制（只收 round 上界可解析
   * + 能量条件可解析 + 技能费用/能量收益可静态得的规则；解析不出一律静默）。
   * 与 ⑧–⑭ 同纪律：**绝不影响** validateGamePlan 的 ok 判定，且**不宣称**能证明实际可行
   * ——它只是计划自身声明的机械核算（见 `energyFeasibilityFindings` 的边界注）。
   */
  energyFeasibility?: boolean
  /**
   * 是否产出 ⑯ 角色职责 finding（默认 true；2026-11-03 P1-4 新增）。
   *
   * advisory 类（opening 归属 / 装备目标属于 carry / 技能链 P0-3 资源时序 / 声明是否有
   * 规则兑现），与压缩文案无关 ⇒ 不受 `--compression-prompt` 门控；显式 `false` 只留给
   * 需要单独静默本类的消费方（v1 无 CLI 旗标接线）。
   *
   * 默认开：与 ⑫⑭⑮ 同性质（起草期推动器）；无 `roles` 键（旧计划）时**整类零 finding**，
   * 因此默认开不会改变旧计划的读数。与 ⑧–⑮ 同纪律：**绝不影响** validateGamePlan 的
   * ok 判定。
   */
  roles?: boolean
  /** Static reachability guardrails (>=7 conjuncts, point-equality HP gates); default true. */
  reachability?: boolean
  /**
   * Whether to emit ⑨b non-empty-selector discard-burn advisory findings (default true).
   * False keeps ⑨a (empty/missing selector) and ⑨c (per-turn tuning quota) active while
   * suppressing repetitive "add all referenced cards to forbid_def_ids / duplicates_only" nudges.
   */
  discardBurnAdvisory?: boolean
}

/** 回注 issue 行数上限（与 agent-loop 的 feedback 截断一致：≤20 条） */
export const LINT_ISSUE_MAX = 20

/** 该 finding 是否为 ⑰ 的统计类（`advisory`；缺省键 ⇒ false） */
export function isAdvisoryLintFinding(finding: PlanLintFinding): boolean {
  return finding.advisory === true
}

/**
 * 按回注级别切分（纯函数、可测）：`blocking` = 真实错误（仍回注 / 仍消耗 `--repair`），
 * `advisory` = ⑰ 的风格观测（只进统计）。**保持各自的原数组次序**（findings 的顺序
 * 本身是稳定读数，切分不得重排）。
 */
export function splitLintFindings(findings: readonly PlanLintFinding[]): {
  blocking: PlanLintFinding[]
  advisory: PlanLintFinding[]
} {
  const blocking: PlanLintFinding[] = []
  const advisory: PlanLintFinding[] = []
  for (const f of findings) (f.advisory === true ? advisory : blocking).push(f)
  return { blocking, advisory }
}

/**
 * ⑰ 统计分桶（纯函数）：按 `advisoryReason` 计数，**固定按 `PLAN_LINT_ADVISORY_REASONS`
 * 的枚举次序输出、零计数的原因也保留**（消费侧可直接进 counters / 报告，不必补齐缺失键；
 * 关闭 `evolutionV3` 时全部为 0）。
 */
export function lintAdvisoryCounts(findings: readonly PlanLintFinding[]): Array<{ reason: PlanLintAdvisoryReason; count: number }> {
  const counts = new Map<PlanLintAdvisoryReason, number>()
  for (const f of findings) {
    if (f.advisory !== true) continue
    const reason = f.advisoryReason ?? "clone-family"
    counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }
  return PLAN_LINT_ADVISORY_REASONS.map((reason) => ({ reason, count: counts.get(reason) ?? 0 }))
}

/** `lintIssueLines` 的开关（缺省 = 只回注 blocking，见 `PlanLintOptions.evolutionV3`） */
export interface LintIssueLineOptions {
  /**
   * 是否把 ⑰ 的统计类 finding 也渲染成回注行（默认 **false**）。
   * 统计/落盘留痕需要完整明细时显式传 `true`。
   */
  includeAdvisory?: boolean
}

/**
 * lint findings → 回注给 LLM 的 issue 行（纯函数、可测）。
 * 形态与 reflect 的校验/核验文本同风格：`"<path> <message>"`（path 在前，便于模型定位）。
 * message 本身已是英文（本文件约定），故整行可安全进 prompt（prompt 英文纪律）。
 *
 * ⑰（2026-12-04）：**缺省过滤 `advisory`**——风格观测不进回注；关闭 `evolutionV3` 时
 * 不存在该标记，输出与改动前逐字节一致。需要完整明细（统计/留痕）传
 * `{ includeAdvisory: true }`。
 * **不在这里算 dropped/计数**——调用方按各自口径决定进 HarnessStats 还是日志。
 */
export function lintIssueLines(findings: readonly PlanLintFinding[], max: number = LINT_ISSUE_MAX, opts?: LintIssueLineOptions): string[] {
  const source = opts?.includeAdvisory === true ? findings : findings.filter((f) => f.advisory !== true)
  return source.slice(0, max).map((f) => `${f.path} ${f.message}`)
}

/**
 * lint 回注闸（纯函数，2026-09-13）：存在**blocking** finding **且**还有回注预算才回注重试。
 * `attempt` = 0 起的当前尝试序号，`budget` = 允许的重试次数（CLI 的 `--repair`）；
 * 最后一次尝试 `attempt === budget` 必放行 —— lint 是 **warning 不是 error**，
 * 预算耗尽后一律按现状落盘/定稿（author 三条路径共用本判据：one-shot / candidates /
 * harness 的 lint 回注预算）。
 *
 * ⑰（2026-12-04）：**只有 `blocking` 计数**——`evolutionV3` 的统计类 finding（`advisory`）
 * 既不触发重试也不消耗预算；关闭时无该标记，判据等价于改动前的 `findings.length > 0`。
 */
export function shouldFeedBackLint(findings: readonly PlanLintFinding[], attempt: number, budget: number): boolean {
  return findings.some((f) => f.advisory !== true) && attempt < Math.max(0, budget)
}

/**
 * D1：`self.canActAgainThisTurn` 是**派生**布尔字段，定义 = ¬`self.declaredEnd` ∧ ¬`opponent.declaredEnd`
 * ∧ `dice.total` ≥ 1（见 fields.ts 的求值分支）。同一规则若既要求它成立、又要求定义里任一否定项成立，
 * 该规则恒假。逐字段矛盾检测（③）只看同字段内的条件，覆盖不到这种跨字段推导，故单列一条。
 *
 * 返回 null = 没有可判定的矛盾（含：条件不是字面量、或两侧都只有否定形态——那种情况不做推断）。
 */
function canActAgainContradictionOf(when: readonly WhenConditionV1[] | undefined, path: string): PlanLintFinding | null {
  const conds = validSimpleWhenConditions(when)
  const positives = conds.filter((c) => c.field === "self.canActAgainThisTurn" && truthyRequirementOf(c))
  if (positives.length === 0) return null
  const conflicts: string[] = []
  for (const c of conds) {
    if (c.field === "self.declaredEnd" && truthyRequirementOf(c)) conflicts.push("self.declaredEnd")
    if (c.field === "opponent.declaredEnd" && truthyRequirementOf(c)) conflicts.push("opponent.declaredEnd")
    if (c.field === "dice.total" && zeroRequirementOf(c)) conflicts.push("dice.total == 0")
  }
  if (conflicts.length === 0) return null
  return {
    kind: "contradiction",
    path,
    message: `field self.canActAgainThisTurn is required to be true together with ${[...new Set(conflicts)].join(" / ")}, but its definition is ¬self.declaredEnd ∧ ¬opponent.declaredEnd ∧ dice.total ≥ 1 (see fields.ts) — this condition group is always false; drop one side or gate on the declaration/dice conditions instead`,
  }
}

/** 条件要求该字段为真（`== true/1` 或 `!= false/0`）；非字面量返回 false（不推断） */
function truthyRequirementOf(cond: SimpleWhenConditionV1): boolean {
  const { op, value } = cond
  if (typeof value === "boolean") {
    if (op === "==") return value
    if (op === "!=") return !value
    return false
  }
  if (typeof value === "number") {
    if (op === "==") return value !== 0
    if (op === "!=") return value === 0
    if (op === ">=") return value >= 1
    if (op === ">") return value >= 0
    return false
  }
  return false
}

/** 条件要求该数值字段为 0（`== 0` / `<= 0` / `< 1`）；非字面量返回 false */
function zeroRequirementOf(cond: SimpleWhenConditionV1): boolean {
  const { op, value } = cond
  if (typeof value !== "number") return false
  if (op === "==") return value === 0
  if (op === "<=") return value >= 0
  if (op === "<") return value >= 1
  return false
}
function lintShapeFinding(plan: GamePlanV1): PlanLintFinding | null {
  const invalid = (path: string): PlanLintFinding => ({
    kind: "chain",
    path,
    message: "invalid rule/condition shape; validate the plan before running lint",
  })
  for (const chain of chainsOf(plan)) {
    for (let i = 0; i < chain.rules.length; i++) {
      const rule = chain.rules[i] as DecisionRuleV1 | null
      const base = `${chain.path}[${i}]`
      if (rule === null || typeof rule !== "object") return invalid(base)
      if (rule.then === undefined || rule.then === null || typeof rule.then !== "object") return invalid(`${base}.then`)
      if (rule.when !== undefined && !Array.isArray(rule.when)) return invalid(`${base}.when`)
      const checkCondition = (c: unknown, path: string): PlanLintFinding | null => {
        if (c === null || typeof c !== "object") return invalid(path)
        if (isAnyOfWhenCondition(c)) {
          if (!Array.isArray(c.anyOf)) return invalid(`${path}.anyOf`)
          for (let j = 0; j < c.anyOf.length; j++) {
            const found = checkCondition(c.anyOf[j], `${path}.anyOf[${j}]`)
            if (found) return found
          }
          return null
        }
        const atom = c as Partial<SimpleWhenConditionV1>
        return typeof atom.field === "string" && typeof atom.op === "string" ? null : invalid(path)
      }
      const when = rule.when ?? []
      for (let j = 0; j < when.length; j++) {
        const found = checkCondition(when[j], `${base}.when[${j}]`)
        if (found) return found
      }
    }
  }
  return null
}

/**
 * 静态 lint（字段/链/矛盾/卡面数值/重复模式）；**纯函数、不读文件、零网络**。
 * 全部为 finding 级提示（warning），不进 validateGamePlan 的 ok 判定——调用方
 * （author / reflect / patch 核验）自行决定是回注重试、进 stats 还是只落日志。
 */
export function lintPlan(plan: GamePlanV1, ctx?: PlanLintContext, opts?: PlanLintOptions): PlanLintFinding[] {
  const shapeFinding = lintShapeFinding(plan)
  if (shapeFinding) return [shapeFinding]
  // ⑰ V3 回注分层：只在显式打开时给「风格观测」类 finding 打 advisory 标记
  // （关闭 ⇒ 全流程不写该键，输出与改动前逐字节一致）。
  const v3 = opts?.evolutionV3 === true
  const findings: PlanLintFinding[] = []
  for (const chain of chainsOf(plan)) {
    // ① 条件包含（早位遮蔽晚位）与 ② 完全重复。
    // F3：配对在**执行序**里做（priority 升序稳定），path 仍取原数组下标。
    const refs = executionOrder(shadowRefsOf(chain))
    const condSets = refs.map((x) => condSet(x.rule.when))
    for (let i = 0; i < refs.length; i++) {
      for (let j = i + 1; j < refs.length; j++) {
        const f = shadowFindingOf(refs[i], refs[j], condSets[i], condSets[j], false)
        if (!f) continue
        // 付费动作骰子不足时不产候选，后续 declareEnd 始终可达；这是执行语义，
        // 不是 V3 风格豁免。互斥 split 分支已在 shadowFindingOf 入口排除。
        if (paidEmptyWhenBeforeDeclareEnd(refs[i], refs[j], ctx)) continue
        if (j === i + 1 && isOverlappingSplitPair(refs[i], refs[j])) {
          findings.push(splitOverlapFindingOf(refs[i], refs[j]))
          continue
        }
        // ⑰⑧：同 when 的同角色不同技能优先级阶梯仍是 V3 风格观测；其余真重复 /
        // 真遮蔽保持 blocking。
        const pairTag = !v3
          ? undefined
          : skillPriorityLadderOf(refs[i], refs[j], condSets[i], condSets[j])
            ? advisoryTagOf("skill-priority-pair")
            : undefined
        findings.push(pairTag === undefined ? f : { ...f, ...pairTag })
      }
    }
    // ①b 判据 A：恒真闸（when 为空 / 全部原子条件命中恒真白名单）逐条报。
    // 与 ① 的「双恒真对」可能并存：① 讲的是「谁遮蔽谁」，本判据讲的是「这条规则本身
    // 恒真 ⇒ 会吞掉其后一切规则」——两者角度不同，故不去重。
    chain.rules.forEach((r, i) => {
      const gate = tautologicalGateOf(r.when)
      if (gate === null) return
      // preview 硬过滤（kills / damage_min）使「恒真 when」≠「恒真闸」：预演条件不满足时
      // 该拍不产候选、后续规则照常可达 ⇒ 不构成遮蔽（伪遮蔽假阳性，见 isPreviewFilteredThen）。
      if (isPreviewFilteredThen(r.then)) return
      const emptyWhen = r.when === undefined || (Array.isArray(r.when) && r.when.length === 0)
      if (emptyWhen && i === chain.rules.length - 1) return
      const at = refs.findIndex((x) => x.ref === `${chain.path}[${i}]`)
      const hasOverlapSibling = at >= 0 && [at - 1, at + 1].some((j) => j >= 0 && j < refs.length && isOverlappingSplitPair(refs[at], refs[j]))
      if (hasOverlapSibling) return
      const f: PlanLintFinding = {
        kind: "chain",
        path: `${chain.path}[${i}]`,
        message: `tautological gate — this rule first-matches everywhere it is evaluated and shadows all later rules in the chain (when is always-true: ${gate}); give it an observable condition, or use an omitted/empty when only on the final rule of this chain`,
      }
      // 空 when 的付费动作在骰不足时自动穿透到后续 declareEnd，不是恒真遮蔽。
      if (paidEmptyWhenBeforeLaterDeclareEnd(refs, f.path, ctx)) return
      findings.push(f)
    })
    // ③ 单规则 when 内矛盾（F4：anyOf 组整组跳过——无法逐字段判定，见文件头）
    chain.rules.forEach((r, i) => {
      const byField = new Map<string, SimpleWhenConditionV1[]>()
      for (const c of validSimpleWhenConditions(r.when)) {
        byField.set(c.field, [...(byField.get(c.field) ?? []), c])
      }
      for (const [field, conds] of byField) {
        if (conds.length < 2) continue
        const msg = contradictionInGroup(conds)
        if (msg) {
          findings.push({ kind: "contradiction", path: `${chain.path}[${i}].when`, message: `field ${field}: ${msg} (this condition group is always false; the rule may be entirely unreachable)` })
        }
      }
      // ③b D1：派生字段 self.canActAgainThisTurn 的跨字段矛盾（同字段矛盾由 ③ 覆盖，这条跨字段）
      const canActFinding = canActAgainContradictionOf(r.when, `${chain.path}[${i}].when`)
      if (canActFinding) findings.push(canActFinding)
    })
    // ④ 卡面数值校核（需 ctx；无 ctx 时整体跳过——对照臂最小干预）
    if (ctx) findings.push(...cardFaceFindings(chain, ctx))
  }
  findings.push(...intentSplitOverlapFindings(plan))
  // ①c F4：跨 scope（global ↔ phase）遮蔽（组合链口径，见 crossScopeShadowFindings）
  findings.push(...crossScopeShadowFindings(plan))
  // ⑤ 重复模式（2026-09-11；纯结构、不需要 ctx——P1/P2/P3/P4/P5 逐条转译）。
  // 压缩提示词控制臂（opts.repetition === false）不产出该批 finding（见 PlanLintOptions）。
  if (opts?.repetition !== false) findings.push(...repetitionFindings(plan, v3))
  // ⑥ 旗标链（2026-09-15；纯结构、不需要 ctx——5 个子类逐条转译）。
  // 与 ⑤ 门控独立（`--compression-prompt off` 不动本类，见 PlanLintOptions.sequence）。
  if (opts?.sequence !== false) findings.push(...sequenceFindings(plan))
  // ⑦ 意图网（2026-09-15 P3；纯结构、不需要 ctx——6 个子类逐条转译，判据同 mesh-stats）。
  if (opts?.mesh !== false) findings.push(...meshFindings(plan))
  // ⑧ 理由层即时性（2026-09-21；需 ctx.cardFace 的 triggerDerived 派生位——advisory，见文件头）。
  if (opts?.reasonImmediacy !== false) findings.push(...reasonImmediacyFindings(plan, ctx))
  // ⑨ 调和弃牌（2026-09-29；纯结构 + 可选 ctx.cardFace 的名称/标签，advisory，见 tuningFindings）。
  if (opts?.tuning !== false) findings.push(...tuningFindings(plan, ctx, opts))
  // ⑩ 意图脚本（2026-09-30 方案 B P2；纯结构，advisory，见 scriptFindings）。
  // 排在最后：static lint 回注行 ≤20 条，脚本类是新类，不应挤掉既有类别的可见性。
  if (opts?.script !== false) findings.push(...scriptFindings(plan))
  // ⑪ defId↔reason 一致性（2026-10-05；需 ctx.cardFace 的卡名词表——advisory，见文件头 ⑪）。
  // 与 ⑩ 同处置：新类排最后，不挤掉既有类别的回注位次。
  if (opts?.reasonDefId !== false) findings.push(...reasonDefIdFindings(plan, ctx, opts?.reasonDefIdThenCard === true))
  // ⑫ estimate 盲区（2026-10-05；需可选 ctx.cardFace 的料理/治疗判定——advisory，见文件头 ⑫）。
  // 与 ⑩⑪ 同处置：新类排最后，不挤掉既有类别的回注位次。
  if (opts?.estimateBlindspot !== false) findings.push(...estimateBlindspotFindings(plan, ctx))
  // ⑬ estimate 腿真 0（2026-10-05；纯静态——对手牌表经 deckCode 解码 + static-priors 桶/类别口径，
  // 不需要 ctx；advisory，见文件头 ⑬）。与 ⑩⑪⑫ 同处置：新类排最后。
  if (opts?.estimateLegTrueZero !== false) findings.push(...estimateLegTrueZeroFindings(plan))
  // ⑭ 打出时机（2026-10-20；需 ctx.cardFace + ctx.cardKindOf——advisory，见文件头 ⑭）。
  // 与 ⑩⑪⑫⑬ 同处置：新类排最后，不挤掉既有类别的回注位次。
  if (opts?.playTiming !== false) findings.push(...playTimingFindings(plan, ctx))
  // ⑮ 能量可行性（2026-11-03 P0-3；需 ctx.cardFace，可选 ctx.deck——advisory，见文件头 ⑮）。
  // 与 ⑩⑪⑫⑬⑭ 同处置：新类排最后。
  if (opts?.energyFeasibility !== false) findings.push(...energyFeasibilityFindings(plan, ctx))
  // ⑯ 角色职责（2026-11-03 P1-4；无 roles 键 ⇒ 整类零 finding）。与 ⑩⑪⑫⑬⑭⑮ 同处置：
  // 新类排最后，不挤掉既有类别的回注位次。
  if (opts?.roles !== false) findings.push(...rolesFindings(plan, ctx))
  if (opts?.reachability !== false) findings.push(...reachabilityFindings(plan, ctx))
  // 文案已明确声明“advisory lint, it never blocks the plan”的规则必须进入 advisory 桶。
  // 统一在出口补齐可防漏标；非 V3 原样返回，保持 finding 对象与键集合不变。
  if (!v3) return findings
  return findings.map((finding) => finding.advisory === true || !finding.message.includes("advisory lint, it never blocks the plan")
    ? finding
    : { ...finding, advisory: true })
}

/**
 * ⑧ 理由层即时词的词表（**唯一来源**；中英双组，测试直接引用本常量钉正反例）。
 *
 * tier A（本常量，**独立命中**）：本身就表达「当即到手」的词——中文
 * 「立即 / 白拿 / 打出即 / 瞬间到手」，英文 `immediately` / `instantly` /
 * `right away` / `on play`。
 *
 * ⚠️ 英文裸词 `free` **不**在本表：实测（output/opening-candidates-20260921/
 * probe-reason-immediacy.ts）d0–d7 旧树的 5 条误报**全部**来自裸 `free`——它在英文
 * 理由里压倒性地当「不花骰/免费」讲（`a free artifact equip every round afterwards`、
 * `free card generation`、`for free`），与"产出即时性"无关。`free` 的即时性读法
 * （`gives us 2 free dice`）走 tier B 的**邻接产出动词**判据（见
 * `REASON_IMMEDIACY_FREE_PATTERNS`）。
 */
export const REASON_IMMEDIACY_PATTERNS: readonly RegExp[] = [
  /立即/,
  /白拿/,
  /打出即/,
  /瞬间到手/,
  /\bimmediately\b/i,
  /\binstantly\b/i,
  /\bright away\b/i,
  /\bon play\b/i,
]

/** tier B 的产出动词（只收**动词**形态——名词化 `generation` 是「便宜/省骰」不是「即时」） */
const REASON_PAYOUT_VERB = "gain|gains|get|gets|getting|generate|generates|produce|produces|draw|draws|drawn|drawing|receive|receives|give|gives|giving"

/**
 * ⑧ 英文 `free` 的**邻接**判据（tier B）：`free` 与一个产出动词同句相邻
 * （≤40 字符、且不跨 `.;:!?` 子句边界）才算「免费白拿」的即时性主张；
 * 裸 `free`（`for free` / `free card generation`）不算（见 `REASON_IMMEDIACY_PATTERNS` 头注）。
 */
export const REASON_IMMEDIACY_FREE_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\bfree\\b[^.;:!?]{0,40}\\b(?:${REASON_PAYOUT_VERB})\\b`, "i"),
  new RegExp(`\\b(?:${REASON_PAYOUT_VERB})\\b[^.;:!?]{0,40}\\bfree\\b`, "i"),
]

/**
 * 理由文本的即时性主张（tier A 独立命中 / tier B 的 free+产出动词）⇒ 回该主张的标签；
 * 未命中 ⇒ undefined。标签进 finding 文案（模型能看到自己哪句话被读成即时性主张）。
 */
function immediacyClaimOf(reason: string): string | undefined {
  const strong = REASON_IMMEDIACY_PATTERNS.find((p) => p.test(reason))
  if (strong !== undefined) return strong.source
  return REASON_IMMEDIACY_FREE_PATTERNS.some((p) => p.test(reason)) ? "free + payout verb" : undefined
}

/** 条目可机械定位到的卡 defId（引用腿，见文件头 ⑧①）：只认**无歧义**的机读槽位 */
function referencedCardDefIdsOf(rule: DecisionRuleV1): number[] {
  const out: number[] = []
  if (rule.then?.action_case === "playCard" && typeof rule.then.card_def_id === "number") {
    out.push(rule.then.card_def_id)
  }
  for (const c of validSimpleWhenConditions(rule.when)) {
    const m = /^(?:self\.)?hand\.(?:hasCard|has)\.(\d+)$/.exec(c.field)
    if (m) out.push(Number(m[1]))
  }
  return [...new Set(out)]
}

/** 触发式产出的类别名（finding 文案用；顺序固定 = dice/draws/energy） */
function triggerDerivedKindsOf(der: { dice?: true; draws?: true; energy?: true }): string[] {
  const out: string[] = []
  if (der.dice === true) out.push("dice")
  if (der.draws === true) out.push("draws")
  if (der.energy === true) out.push("energy")
  return out
}

/**
 * ⑧ 理由层即时性的转译（2026-09-21；判据见文件头 ⑧）。
 *
 * 逐条目（规则链 / opening.mulligan / selectCard）取「引用腿 + 事实腿 + 文本腿」三条，
 * 全命中报一条 finding（path = 该条目的 `.reason`，与 validate 的路径口径一致）。
 * 同一 reason 引用多张卡时逐卡各报一条（各自的事实前提不同，合并会丢信息）。
 * ctx 缺省 / cardFace 缺省 / 表为空（@gi-tcg/data 源码不可读的降级态）⇒ 整类静默，
 * 与 ④ 卡面数值腿的降级口径同源（宁漏不误判；环境故障不得读成模型的错误）。
 */
function reasonImmediacyFindings(plan: GamePlanV1, ctx?: PlanLintContext): PlanLintFinding[] {
  const face = ctx?.cardFace
  if (face === undefined || face.size === 0) return []
  const out: PlanLintFinding[] = []
  const check = (reason: unknown, defIds: readonly number[], path: string): void => {
    if (typeof reason !== "string" || reason === "") return
    const claim = immediacyClaimOf(reason)
    if (claim === undefined) return
    for (const defId of defIds) {
      const der = face.get(defId)?.triggerDerived
      if (der === undefined) continue
      const kinds = triggerDerivedKindsOf(der)
      if (kinds.length === 0) continue
      const name = face.nameOf?.(defId)
      out.push({
        kind: "reason-immediacy",
        path,
        message: `reason claims an immediate payout (matched "${claim}") but card ${defId}${name !== undefined ? ` ${name}` : ""}'s ${kinds.join("/")} output is trigger-derived — the deck detail line shows the amount, but the effect only resolves on a trigger (an event hook or the status the card creates), not when the card is played; rewrite the reason from the card text or drop the immediacy claim (advisory lint, it never blocks the plan)`,
      })
    }
  }
  for (const chain of chainsOf(plan)) {
    chain.rules.forEach((rule, i) => {
      check(rule.reason, referencedCardDefIdsOf(rule), `${chain.path}[${i}].reason`)
    })
  }
  ;(plan.opening?.mulligan ?? []).forEach((rule, i) => {
    const defIds = [rule.keep?.cardDefId, rule.toss?.cardDefId].filter((id): id is number => typeof id === "number")
    check(rule.reason, [...new Set(defIds)], `opening.mulligan[${i}].reason`)
  })
  ;(plan.selectCard ?? []).forEach((rule, i) => {
    const id = rule.choose?.cardDefId
    check(rule.reason, typeof id === "number" ? [id] : [], `selectCard[${i}].reason`)
  })
  return out
}

/**
 * ⑨ 调和弃牌（2026-09-29，`kind="tuning"`，advisory、纯结构 + 可选 ctx.cardFace）。
 *
 * 背景（审计见 `output/attribution-testdata/_audit-infra/INFRA-DIAGNOSIS.md` R2）：调和
 * 恒定弃「引擎候选序里最靠前的手牌」，即**手牌序第 1 张**；而树在 2026-09-29 之前
 * 根本没有表达"弃哪张牌"的键。实测 `_iter-3` 6 局 10 次调和：10/10 弃 `hand[0]`，
 * 其中 2 次弃掉 `311502 祭礼剑`（同一棵树 p54 就是"装武器"规则）、1 次弃掉
 * `213031 冒险憧憬`（锚点 combo 的 requiredCardDefIds）。
 *
 * 本类逐条调和规则报 finding（三类，互相独立，可同时命中）：
 * - **无任何 `discard` 约束**（或约束全为空）⇒ 报"弃牌对象 = 手牌序第 1 张"；
 * - **有约束但仍可能弃掉本树自己依赖的牌** ⇒ 报具体 defId 与依赖它的规则位置；
 * - **每回合配额闸**（⑨c，2026-09-29 同日追加）⇒ 调和规则自带"本回合还没调过"的闩锁：
 *   ① 自身 `when` 读 `plan.turnFlag.<X> == false` 且 `<X>` 由某条**调和规则**的 `setsTurn` 置位；
 *   ② 自身 `when` 读 `self.lastActionCase != "elementalTuning"`。
 *   **规则里没有任何调和次数上限**（调和是快速行动，每次 = 弃 1 张手牌换 1 枚出战角色元素骰、
 *   总骰数不变），所以配额闸只会**封顶自己的骰子修正能力**：既不解决"弃错牌"（那是 `discard`
 *   的事），又会在还差元素时把第二次、第三次值得做的调和判死。正确形态 = 需求型**自限**闸
 *   （`dice.<出战元素>+omni <= N` / `hand.count >= M`：每次调和高该元素计数 +1、手牌 −1，闸自然收敛）。
 *
 * 依赖面（引用腿，`planCardReferences`）= `then.card_def_id` / `when` 的
 * `hand.hasCard.<id>`（兼容旧写法 `hand.has.<id>`）/ `hand.<id>.attached.*` /
 * `self.cardPlayedThisTurn.<id>` / `opening.mulligan` 的 keep `cardDefId` /
 * `selectCard[].choose.cardDefId`（V2 意图局部规则同扫；`mulligan.toss` **不算依赖**）。
 *
 * 判据纪律（宁漏不误判）：
 * - `discard.duplicates_only === true` ⇒ **全树不判**（只弃冗余副本，语义上已安全）；
 * - `forbid_def_ids` / `forbid_tags` 已覆盖该 defId ⇒ 跳过；
 * - tag 腿需要 `ctx.cardFace` 提供该卡 tags；取不到 tags 时**不判**（宁可漏）；
 * - defId 在 `allow_*` 之外 ⇒ 跳过（它不可能被弃）。
 * 全部为 warning 级，**绝不阻断**落盘（lint 全家同纪律）。
 */
function tuningFindings(plan: GamePlanV1, ctx?: PlanLintContext, opts?: PlanLintOptions): PlanLintFinding[] {
  const face = ctx?.cardFace
  if (!hasTuningRule(plan)) return []
  const out: PlanLintFinding[] = []
  // ⑨b 的判据内核（**唯一实现** = `discardBurnRisksOf`）：本类的 advisory finding 与
  // 落盘前的「自相残杀」校验（`checkDiscardBurn`）必须同源，不得各写一套语义。
  const riskyByPath = new Map(discardBurnRisksOf(plan, ctx).map((r) => [r.path, r.refs]))
  // ⑨c：被任意**调和规则**的 setsTurn 置位的旗标名（用于识别"自闩式配额闸"）
  const tuningTurnFlags = new Set<string>()
  for (const { rule } of tuningRulesOf(plan)) {
    for (const name of rule.setsTurn ?? []) tuningTurnFlags.add(name)
  }
  const nameOfCard = (defId: number): string => {
    const n = face?.nameOf?.(defId)
    return n !== undefined ? `${defId} ${n}` : String(defId)
  }
  for (const { rule, path } of tuningRulesOf(plan)) {
    // ⑨c 每回合配额闸（先报：它封的是"能不能再调一次"，比弃牌选择更上游）
    const quota = tuningQuotaGateOf(rule, tuningTurnFlags)
    if (quota !== null) {
      out.push({
        kind: "tuning",
        path: `${path}.when`,
        message: `per-turn quota gate on elemental tuning (${quota}) — the rules put no limit on how often you may tune: it is a fast action, each use costs 1 hand card and yields 1 die of the active character's element while the total dice count stays the same, so a second or third tuning in the same action window is legitimate whenever the dice are still short of what you want to pay. A latch like this only caps your own dice fixing (and "self.lastActionCase != elementalTuning" does not even survive an intervening action); gate on the need instead — a self-limiting condition such as {"field": "dice.<active element>+omni", "op": "<=", "value": N} or {"field": "hand.count", "op": ">=", "value": M} converges by itself because every tuning raises that element count by 1 and costs 1 card — and protect the cards you cannot lose with then.discard rather than by capping the count. advisory lint, it never blocks the plan`,
      })
    }
    const spec = rule.then?.discard
    const specEmpty =
      spec === undefined ||
      (spec.duplicates_only !== true &&
        (spec.allow_def_ids?.length ?? 0) === 0 &&
        (spec.allow_tags?.length ?? 0) === 0 &&
        (spec.forbid_def_ids?.length ?? 0) === 0 &&
        (spec.forbid_tags?.length ?? 0) === 0 &&
        (spec.prefer?.length ?? 0) === 0)
    // 依赖-冲突扫描（判据内核 = `discardBurnRisksOf`；duplicates_only 全树不判，见函数头纪律）
    const risky = riskyByPath.get(path) ?? []
    if (specEmpty) {
      const example = risky.length > 0
        ? ` your own tree depends on ${risky.slice(0, 3).map((r) => `${nameOfCard(r.defId)} (referenced by ${r.paths[0]})`).join(", ")}${risky.length > 3 ? ` and ${risky.length - 3} more` : ""};`
        : ""
      out.push({
        kind: "tuning",
        path: `${path}.then`,
        message: `elemental tuning without a discard selector — the runtime discards whichever hand card the engine lists first (hand order, i.e. hand slot 1), so any "tune away a spare card" intent in the reason cannot be honoured; constrain it with then.discard (duplicates_only, or allow_def_ids / allow_tags, or prefer)${example} advisory lint, it never blocks the plan`,
      })
      continue
    }
    if (opts?.discardBurnAdvisory === false) continue
    if (risky.length === 0) continue
    out.push({
      kind: "tuning",
      path: `${path}.then.discard`,
      message: `this discard selector can still tune away cards the plan itself needs: ${risky.slice(0, 3).map((r) => `${nameOfCard(r.defId)} (referenced by ${r.paths[0]})`).join(", ")}${risky.length > 3 ? ` and ${risky.length - 3} more` : ""} — add them to forbid_def_ids (or switch to duplicates_only) so the tuning cannot throw away a combo piece; advisory lint, it never blocks the plan`,
    })
  }
  return out
}

/** 全树的 elementalTuning 决策规则（策略链 + V2 意图局部规则；⑨ 的唯一枚举点） */
function tuningRulesOf(plan: GamePlanV1): Array<{ rule: DecisionRuleV1; path: string }> {
  const out: Array<{ rule: DecisionRuleV1; path: string }> = []
  for (const chain of chainsOf(plan)) {
    chain.rules.forEach((rule, i) => {
      if (rule.then?.action_case === "elementalTuning") out.push({ rule, path: `${chain.path}[${i}]` })
    })
  }
  const intents = (plan as unknown as { intents?: Array<{ rules?: DecisionRuleV1[] }> }).intents
  ;(intents ?? []).forEach((intent, k) => {
    ;(intent.rules ?? []).forEach((rule, i) => {
      if (rule.then?.action_case === "elementalTuning") out.push({ rule, path: `intents[${k}].rules[${i}]` })
    })
  })
  return out
}

/**
 * ⑨c 每回合配额闸的**机械指纹**（返回命中的指纹描述，未命中 ⇒ null）。
 *
 * 两条指纹都只认"调和规则**自身**的 when 里出现的自限闩锁"，因此无假阳性：
 * ① `plan.turnFlag.<X>` `== false`，且 `<X>` 由某条调和规则的 `setsTurn` 置位
 *    ——"本回合还没调过"式自闩；
 * ② `self.lastActionCase != "elementalTuning"` ——"上一次不能是调和"式自闩（更弱，
 *    任何中间动作都会复位，实测同回合仍调了两次）。
 *
 * **对照**：调和规则 `setsTurn` + **另一条规则**读 `plan.turnFlag.<X> == true` 是合法的
 * 同窗口**顺序**写法（sequence-fields.md 的标准范例），不在本判据内 —— 区分点只看
 * "是不是**调和规则自己**在读 `== false`"。
 */
function tuningQuotaGateOf(rule: DecisionRuleV1, tuningTurnFlags: ReadonlySet<string>): string | null {
  for (const atom of allWhenAtoms(rule.when)) {
    if (atom.field === "self.lastActionCase" && atom.op === "!=" && atom.value === "elementalTuning") {
      return 'self.lastActionCase != "elementalTuning"'
    }
    const m = /^plan\.turnFlag\.([A-Za-z][A-Za-z0-9_]{0,31})$/.exec(atom.field)
    if (m && atom.op === "==" && atom.value === false && tuningTurnFlags.has(m[1])) {
      return `plan.turnFlag.${m[1]} == false (set by a tuning rule's setsTurn)`
    }
  }
  return null
}

/** when 的**全部原子条件**（含 anyOf 组成员；配额闸可能藏在析取组里；⑪⑫ 亦复用） */
function allWhenAtoms(when: readonly WhenConditionV1[] | undefined): SimpleWhenConditionV1[] {
  const out: SimpleWhenConditionV1[] = []
  const visit = (c: unknown): void => {
    if (c === null || typeof c !== "object") return
    if (isAnyOfWhenCondition(c)) {
      if (Array.isArray(c.anyOf)) for (const m of c.anyOf) visit(m)
      return
    }
    const atom = c as Partial<SimpleWhenConditionV1>
    if (typeof atom.field === "string" && typeof atom.op === "string") out.push(atom as SimpleWhenConditionV1)
  }
  if (Array.isArray(when)) for (const c of when) visit(c)
  return out
}

/** 该树是否有任何 elementalTuning 规则（⑨ 的快速短路用） */
function hasTuningRule(plan: GamePlanV1): boolean {
  return tuningRulesOf(plan).length > 0
}

/**
 * ⑨ 的引用腿：全树对某张卡的**依赖**（defId → 依赖它的位置清单）。
 * 只收机械无歧义的槽位；anyOf 组成员同样扫（成员也是"必须持有该卡"的合取要求之一）。
 */
function planCardReferences(plan: GamePlanV1): Map<number, string[]> {
  const refs = new Map<number, string[]>()
  const add = (defId: unknown, path: string): void => {
    if (typeof defId !== "number") return
    refs.set(defId, [...(refs.get(defId) ?? []), path])
  }
  const scanWhen = (when: WhenConditionV1[] | undefined, path: string): void => {
    const visit = (c: WhenConditionV1, p: string): void => {
      if (isAnyOfWhenCondition(c)) {
        c.anyOf.forEach((m, i) => visit(m, `${p}.anyOf[${i}]`))
        return
      }
      const field = c.field
      let m = /^(?:self\.)?hand\.(?:hasCard|has)\.(\d+)$/.exec(field)
      if (m) add(Number(m[1]), p)
      m = /^hand\.(\d+)\.attached\.\d+$/.exec(field)
      if (m) add(Number(m[1]), p)
      m = /^self\.cardPlayedThisTurn\.(\d+)$/.exec(field)
      if (m) add(Number(m[1]), p)
    }
    ;(when ?? []).forEach((c, i) => visit(c, `${path}[${i}]`))
  }
  const scanRule = (rule: DecisionRuleV1, path: string): void => {
    add(rule.then?.card_def_id, `${path}.then.card_def_id`)
    scanWhen(rule.when, `${path}.when`)
  }
  for (const chain of chainsOf(plan)) {
    chain.rules.forEach((rule, i) => scanRule(rule, `${chain.path}[${i}]`))
  }
  // V2 意图局部规则（V1 树该键缺省 ⇒ 整段不执行）
  const intents = (plan as unknown as { intents?: Array<{ rules?: DecisionRuleV1[] }> }).intents
  ;(intents ?? []).forEach((intent, k) => {
    ;(intent.rules ?? []).forEach((rule, i) => scanRule(rule, `intents[${k}].rules[${i}]`))
  })
  ;(plan.opening?.mulligan ?? []).forEach((r, i) => {
    // 只收 `keep`：`toss` 语义 = "这张牌我不要"，不是依赖（收了会误报）。
    add(r.keep?.cardDefId, `opening.mulligan[${i}].keep.cardDefId`)
  })
  ;(plan.selectCard ?? []).forEach((r, i) => add(r.choose?.cardDefId, `selectCard[${i}].choose.cardDefId`))
  return refs
}

/** 卡面 tags（小写；取不到 ⇒ 空数组 —— tag 腿"宁可漏"的唯一分支点，⑨b/⑨ 共用） */
function cardTagsOf(face: PlanLintContext["cardFace"], defId: number): string[] {
  const tags = (face?.get(defId) as { tags?: string[] } | undefined)?.tags
  return (tags ?? []).map((t) => t.toLowerCase())
}

/**
 * ⑨b 的**判据内核**（2026-10-10 抽出；③ 的落盘前差集校验与 ⑨b advisory **同源**）。
 *
 * 对每条 `action_case: "elementalTuning"` 的规则，确定性算出「会被该选择器选中弃掉
 * （= 通过 discard 的 allow/forbid 过滤 ⇒ 引擎真的可能把它作为弃牌目标）、且本树自己
 * 引用（`planCardReferences` 的引用腿）、且不在 `forbid_def_ids`/`forbid_tags` 保护内」
 * 的 defId 集合。这是纯结构计算：不模拟对局、不看手牌、零随机。
 *
 * 判据纪律与 ⑨b 完全一致（复用同一段语义，**不得**在这里另立口径）：
 * - `discard.duplicates_only === true` ⇒ **全树不判**（只弃同 defId ≥2 张的冗余副本）；
 * - `forbid_def_ids` / `forbid_tags` 覆盖 ⇒ 跳过（**唯一的"保护"通道**）；
 * - tag 腿需要 `ctx.cardFace` 给 tags，取不到 ⇒ 不判（宁可漏）；
 * - defId 落在 `allow_def_ids`/`allow_tags` 之外 ⇒ 跳过（它不可能被选中）；
 * - **不做任何 when 求值**：调用方按"该规则在别的局面下可能生效"处理（宁漏不误判）。
 *
 * 返回逐规则明细（仅含 `refs` 非空的规则，按树序）；`refs` 保留引用腿的插入序
 * （= 扫描序），供 message 渲染与 `nameOf` 取名。
 */
export interface DiscardBurnRiskRule {
  /** 调和规则在树里的位置（链级 `rules[i]` / 意图局部 `intents[k].rules[i]`） */
  path: string
  /** 该规则的风险 defId（升序去重；= `refs.map(r => r.defId)` 排序后） */
  defIds: number[]
  /** defId → 引用它的位置清单（收窄/排序前的原始取数面，渲染与取证用） */
  refs: Array<{ defId: number; paths: string[] }>
}

export function discardBurnRisksOf(plan: GamePlanV1, ctx?: PlanLintContext): DiscardBurnRiskRule[] {
  const face = ctx?.cardFace
  if (!hasTuningRule(plan)) return []
  const refs = planCardReferences(plan)
  const out: DiscardBurnRiskRule[] = []
  for (const { rule, path } of tuningRulesOf(plan)) {
    const spec = rule.then?.discard
    if (spec?.duplicates_only === true) continue
    const risky: Array<{ defId: number; paths: string[] }> = []
    for (const [defId, paths] of refs) {
      if (spec?.forbid_def_ids?.includes(defId) === true) continue
      const tags = cardTagsOf(face, defId)
      if (tags.length > 0 && spec?.forbid_tags?.some((t) => tags.includes(t.toLowerCase())) === true) continue
      const hasAllow = (spec?.allow_def_ids?.length ?? 0) > 0 || (spec?.allow_tags?.length ?? 0) > 0
      let allowed = true
      if (hasAllow) {
        const byId = spec?.allow_def_ids?.includes(defId) === true
        const byTag = tags.length > 0 && spec?.allow_tags?.some((t) => tags.includes(t.toLowerCase())) === true
        allowed = byId || byTag
      }
      if (allowed) risky.push({ defId, paths })
    }
    if (risky.length > 0) {
      out.push({ path, defIds: [...risky.map((r) => r.defId)].sort((a, b) => a - b), refs: risky })
    }
  }
  return out
}

/** 落盘前「弃牌自相残杀」校验结果的**回注 issue 行**前缀（机器可读标记；测试与日志按它定位） */
export const DISCARD_BURN_ISSUE_PREFIX = "discard-burn:"

/**
 * 本类回注的**独立重试预算**（不占 `--repair` / lint 回注预算——它是"计划自相残杀"，
 * 比 advisory 严重，见 `checkDiscardBurn` 的动机）。取值 1 = 命中时只打回一次。
 *
 * 为什么是 1 且必须收敛：命中意味着"模型写下的禁弃清单漏了它自己引用的牌"，修法机械
 * （把 defId 加进 `forbid_def_ids`）且一次就能改对；预算再大只是拿有限轮次赌模型，而
 * 每多打回一次就多消耗一轮/多一次全量稿重发。预算用尽 ⇒ **一律放行落盘 + 留痕**
 * （console 中文警告行 + `sampling.discardBurnRisk`，见 `cli/plan-landing.ts`），
 * 绝不因为本类校验而让产物整体缺席（lint 全家"绝不阻断落盘"的纪律不变）。
 */
export const DISCARD_BURN_RETRY_BUDGET = 0

/** 落盘前「弃牌自相残杀」校验结果（③，`checkDiscardBurn`；纯函数、无副作用） */
export interface DiscardBurnCheck {
  /** 全树风险 defId 并集（升序去重）；空 = **无风险 ⇒ 零行为差、零新键** */
  defIds: number[]
  /** 逐规则明细（仅含命中的规则，按树序） */
  byRule: DiscardBurnRiskRule[]
  /** 回注给 LLM 的 retry-triggering issue 行（英文；空 = 无风险） */
  issues: string[]
}

/**
 * 落盘前「弃牌自相残杀」校验（③，2026-10-10）。
 *
 * 动机（`output/l1-integration-battles-20261010/OBSERVATIONS.md` §5.6/§6.5）：reflect 轮里
 * merge feedback 的 ⑨b lint **点名了 6 张会被自己的弃牌选择器烧掉的牌**，模型也逐条复述
 * 并写进了施工清单，但落盘清单漏了 `322008 立本`（14 项 forbid 里含另 5 张）⇒ 随后 20 局
 * 实跑真的把它烧了 1 次（`r1/game-0014 seq27`）。⑨b 是 advisory warning：回注预算耗尽后
 * **照样落盘**，于是"想清楚了 → 写进计划了 → 落盘丢了"这条链没有任何机械闸。
 *
 * 本函数把 ⑨b 的判据内核（`discardBurnRisksOf`）升格为**落盘前的确定性差集校验**：
 * 非空 ⇒ 调用方按 retry-triggering issue 回注（独立预算，见 `shouldFeedBackDiscardBurn`），
 * 预算真耗尽仍要落盘 ⇒ 产物留痕 `sampling.discardBurnRisk` + console 警告行。
 *
 * 兼容（零行为差）：无调和规则 / 无 discard 选择器 / 无引用 / 全部被 forbid 保护 /
 * `duplicates_only` ⇒ `defIds` 与 `issues` 皆空 ⇒ 调用方不写任何新键、不走任何新分支。
 */
export function checkDiscardBurn(plan: GamePlanV1, ctx?: PlanLintContext): DiscardBurnCheck {
  const byRule = discardBurnRisksOf(plan, ctx)
  if (byRule.length === 0) return { defIds: [], byRule: [], issues: [] }
  const face = ctx?.cardFace
  const nameOfCard = (defId: number): string => {
    const n = face?.nameOf?.(defId)
    return n !== undefined ? `${defId} ${n}` : String(defId)
  }
  // 列表上限（提示词纪律：一次回注 ≤20 行；单行也不宜无界增长）。20 足以覆盖真实树的
  // 引用面；超限时明说截断，并要求"把清单里的 defId 全部"加进 forbid。
  const MAX_LISTED = 20
  const issues = byRule.map((r) => {
    const listed = r.refs.slice(0, MAX_LISTED).map((x) => `${nameOfCard(x.defId)} (referenced by ${x.paths[0]})`)
    const more = r.refs.length > MAX_LISTED ? ` and ${r.refs.length - MAX_LISTED} more` : ""
    return `${r.path}.then.discard ${DISCARD_BURN_ISSUE_PREFIX} this discard selector can still tune away ${r.refs.length} card(s) the plan itself depends on: ${listed.join(", ")}${more}`
      + ` — every one of them passes allow/forbid, so the runtime can actually pick it as the discard target and the plan would throw away its own combo pieces during play.`
      + ` Fix the selector: add each listed defId to then.discard.forbid_def_ids (or switch to duplicates_only: true, or narrow allow_def_ids / allow_tags until none of them can be selected), then submit the corrected plan again.`
      + ` This is self-sabotage rather than a style warning, so it triggers a retry on its own budget (it does not wait for the static lint budget); if that budget is already spent the plan lands anyway and the product records sampling.discardBurnRisk.`
  })
  const defIds = [...new Set(byRule.flatMap((r) => r.defIds))].sort((a, b) => a - b)
  return { defIds, byRule, issues }
}

/**
 * ③ 回注闸（纯函数）：命中且独立预算未尽 ⇒ 回注。**调用方另需确认还有下一次尝试机会**
 * （author one-shot = `attempt < repair`、harness = `remaining > 0`）——本闸不替调用方
 * 判断轮次；只在"有机会"时才回注，否则一律放行落盘 + 留痕（不阻断产物）。
 */
export function shouldFeedBackDiscardBurn(
  check: DiscardBurnCheck,
  used: number,
  budget: number = DISCARD_BURN_RETRY_BUDGET,
): boolean {
  return check.defIds.length > 0 && used < budget
}

/**
 * ⑦ 意图网转译（P3，设计 §6.3 的 6 个子类；判据与 `plan:mesh-stats` **同源**——
 * 静态读数全部来自 `mesh-stats.ts` 的 `collectMeshStatics`/`summarizeMeshStatics`，
 * 意图内稀释复用同一 `sequenceRefsOf`，不另写一套图论）：
 *
 * | | 子类 | 判据 |
 * |---|---|---|
 * | ① | 孤立意图 | 无入边且无出边（且非唯一意图，同 mesh-stats 口径） |
 * | ② | 入口遮蔽 | 恒真 `entry_when` 被更高优先级恒真入口遮蔽 |
 * | ③ | 死边 | 被同源更高优先级恒真边遮蔽 |
 * | ④ | 不可达意图 | 从 E_eff 沿声明边的可达闭包之外 |
 * | ⑤ | 空意图 | 无局部规则、脚本步和出边 |
 * | ⑥ | 意图内稀释 | 局部规则的序列字段引用**全部**落在 anyOf 内（与链级 ③ 同判据） |
 *
 * 全部为 warning 级（lint 从不阻断）；`unknown` 桶**不产出** finding（条件蕴含不判定，
 * 设计 §9.1 风险 4：禁止把未判定项渲染成死边）。V1 树（无 `intents`）恒零 finding。
 */
function meshFindings(plan: GamePlanV1): PlanLintFinding[] {
  const view = plan as unknown as { intents?: unknown }
  if (!Array.isArray(view.intents) || view.intents.length === 0) return []
  const model = collectMeshStatics(view as { intents?: never })
  const summary = summarizeMeshStatics(model)
  const out: PlanLintFinding[] = []
  for (const id of summary.orphanIntents) {
    out.push({
      kind: "mesh",
      path: `intent:${id}`,
      message: `intent "${id}" has neither inbound nor outbound edges (written but not connected) — declare a next edge from it, point an edge at it, or delete it`,
    })
  }
  for (const id of summary.entryShadowedIntents) {
    out.push({
      kind: "mesh",
      path: `intent:${id}`,
      message: `intent "${id}" has an always-true entry_when that is shadowed by the always-true entry of "${summary.tautologicalEntryWinner ?? "?"}" (higher entry_priority) — it can never be entered; make the precedence explicit (give it an observable entry_when) or delete it`,
    })
  }
  for (const edge of summary.shadowedEdges) {
    out.push({
      kind: "mesh",
      path: `edge:${edge}`,
      message: `edge ${edge} is never evaluated: a same-source always-true edge with higher priority swallows it — the fallback route is already eaten by the tautological edge (raise this edge's priority or drop the tautological one)`,
    })
  }
  for (const id of summary.unreachableIntents) {
    out.push({
      kind: "mesh",
      path: `intent:${id}`,
      message: `intent "${id}" is mechanically unreachable (no path from any effective entry) — add an inbound edge from a reachable intent, or delete it`,
    })
  }
  for (const intent of model.intents) {
    const hasRules = (intent.rules?.length ?? 0) > 0
    const hasEdges = (intent.next?.length ?? 0) > 0
    const hasScript = Array.isArray(intent.script?.steps) && intent.script.steps.length > 0
    if (!hasRules && !hasEdges && !hasScript) {
      out.push({
        kind: "mesh",
        path: `intent:${intent.id}`,
        message: `intent "${intent.id}" is an empty shell (no local rules and no next edge) — fill in rules or delete the intent`,
      })
    }
    for (const rule of intent.rules ?? []) {
      const seq = sequenceRefsOf(rule)
      if (seq.total > 0 && seq.inAnyOf === seq.total) {
        out.push({
          kind: "mesh",
          path: `intent:${intent.id}:global:${rule.priority}`,
          message: "sequence field read only inside anyOf (diluted read) — make it a conjunction so the setup is actually required (same criterion as the chain-level diluted read)",
        })
      }
    }
  }
  return out
}

/**
 * ⑩ 意图脚本转译（2026-09-30 方案 B P2；`kind="script"`，advisory）：
 *
 * | | 子类 | 判据 | 状态 |
 * |---|---|---|---|
 * | a | 脚本步 then 与同意图局部规则重复 | 无法区分"退化脚本"与**规定写法** | **整类跳过**（见下） |
 * | b | checkpoint 恒真冗余 | `checkpoint` **写了**且是空数组（≡ 省略形态） | 做 |
 * | c | 脚本尾部有跑不到的风险 | `steps.length > ceil(intent.horizon.max)`（与 validate #20a 同判据） | 做 |
 * | d | restart 无硬顶 | `after_exhausted:"restart"` 且无 `horizon.max` | 不做（validate #20d 已给同一判据的 warning；lint 不重复） |
 *
 * **(a) 为什么整类跳过**：§8.4 明文规定"进入脚本的每一步都排在该意图的 `rules` 之前；
 * 你要先写清楚脚本步失败时交回哪条规则"——于是"脚本步的 then 与某条局部规则的 then
 * 相同"恰恰是**推荐的兜底写法**（脚本步先试、规则接管），任何"重复"判据都会在正确写法上
 * 误报。规格 §8.4 也把"pattern-stats 的克隆家族判据是否因脚本步与规则同 then 而误报"
 * 列为待验证项 ⇒ 本类按"宁可不做"处置（评审口径：判据无法区分正常写法时整类跳过）。
 *
 * **(b) 只报空数组形态**：`checkpoint` 省略与 `[]` 语义完全等价（都恒真，合法形态，
 * **不报**）；只有"显式写了 `checkpoint: []`"才是可机械判定的冗余（复制粘贴残留）。
 * 更广的"逻辑恒真"（如 `dice.x >= 0`）需要字段语义推理，判不准 ⇒ 不做。
 *
 * **(c) 与 validate #20a 的分工**：同一判据在 validate 是 warning（draft 校验面），
 * 在 lint 是 finding（回注 LLM 的重试面）；两处文案各自独立（lint 文案短、可回注）。
 * 判据是**条件式**的：`horizon.max` 数的是意图存活期间消费的动作数，而步可以不消费动作
 * 地被跳过（`next-step` / `skip-step`）⇒ 只有「每一步都落地」时尾部才跑不到；动作数是
 * 整数、运行时判 `actionsSinceEntry >= max` ⇒ 非整数 `max` 的实际硬顶是 `ceil(max)`。
 *
 * 全部为 warning 级、纯结构、零 ctx；无 `intents`（V1 树）恒零 finding。
 */
function scriptFindings(plan: GamePlanV1): PlanLintFinding[] {
  const view = plan as unknown as { intents?: unknown }
  if (!Array.isArray(view.intents) || view.intents.length === 0) return []
  const out: PlanLintFinding[] = []
  for (const raw of view.intents) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue
    const intent = raw as { id?: unknown; horizon?: unknown; script?: unknown }
    const id = typeof intent.id === "string" && intent.id.length > 0 ? intent.id : null
    if (id === null) continue
    const script = intent.script
    if (script === null || typeof script !== "object" || Array.isArray(script)) continue
    const steps = (script as { steps?: unknown }).steps
    if (!Array.isArray(steps) || steps.length === 0) continue
    /** 只保留形态正确的步（形态问题由 validate #14 报，lint 不重复） */
    const validSteps = steps.filter((s): s is ScriptStepV2 => s !== null && typeof s === "object" && !Array.isArray(s))
    const horizon = intent.horizon
    const horizonMax = (horizon !== null && typeof horizon === "object" && !Array.isArray(horizon))
      ? (horizon as { max?: unknown }).max
      : undefined
    // (c) 尾部有跑不到的风险（steps.length > ceil(horizon.max)）；动作数是整数，实际硬顶 = ceil(max)
    if (typeof horizonMax === "number" && Number.isFinite(horizonMax)) {
      const cap = Math.ceil(horizonMax)
      if (steps.length > cap) {
        out.push({
          kind: "script",
          path: `intent:${id}.script.steps`,
          message: `script has ${steps.length} steps but horizon.max is ${horizonMax}: horizon.max caps the actions consumed while this intent is active, so if every step lands as an action the last ${steps.length - cap} step(s) can never run (skipped steps do not consume actions) — a soft finding; raise horizon.max to at least ${steps.length} or shorten the script`,
        })
      }
    }
    // (b) 显式空 checkpoint（≡ 省略形态）
    steps.forEach((rawStep, k) => {
      if (rawStep === null || typeof rawStep !== "object" || Array.isArray(rawStep)) return
      const checkpoint = (rawStep as { checkpoint?: unknown }).checkpoint
      if (!Array.isArray(checkpoint) || checkpoint.length > 0) return
      out.push({
        kind: "script",
        path: `intent:${id}:script:${k}.checkpoint`,
        message: "checkpoint is written as an empty array, which is exactly the same as omitting it (always true) — drop the key, or give it an observable condition so on_checkpoint_fail can ever fire",
      })
    })
    // ── (e) 入口自锁（探针 qm/d0 的机械判据）────────────────────────────
    // entry_when 与**脚本步的 checkpoint/then** 共享 ≥2 个**稀缺**字段 ⇒ 入口复刻了 payoff 的
    // 稀缺条件，意图可能整局进不去（qm/d0：4 重合取 ⇒ 8 局 0 进入）。
    // 判据来源 = `script-skeleton.ts` 的 `isScarceScriptField`（单一来源；推导器生成入口时
    // 也按它剪枝）。**刻意不算稀缺**：`opponent.active.aura` / `opponent.active.hp` 这类窗口
    // —— 它们不依赖手牌/骰子，且正是 payoff 的判据；判不准的不报（宁漏不误判）。
    const entryWhen = (intent as { entry_when?: unknown }).entry_when
    const entryScarce = scarceFieldKeysOfConditions(Array.isArray(entryWhen) ? (entryWhen as WhenConditionV1[]) : undefined)
    if (entryScarce.length > 0) {
      const stepScarce = scarceFieldKeysOfSteps(validSteps as ScriptStepV2[])
      const shared = entryScarce.filter((key) => stepScarce.includes(key))
      if (shared.length >= 2) {
        out.push({
          kind: "script",
          path: `intent:${id}.entry_when`,
          message: `entry_when repeats the script's scarce payoff conditions (${shared.join(", ")}): the entry is at least as strict as the payoff, so the intent may never be entered at all (the 2026-09-30 probe's qm/d0 tree entered 0 times in 8 games with such a 4-conjunct entry) — keep the entry high-hit (character in play / aura or hp window) and let the step's then/checkpoint take over the scarce part`,
        })
      }
    }
    // ── (f) checkpoint 空转（探针 ds/d7 的机械判据）────────────────────
    // 单步 checkpoint 合取 ≥3 条且含稀缺字段 ⇒ 门槛过严（ds/d7：3 条 checkpoint 113/120 次
    // 不成立，进入 120 次只推进 4 次）。
    steps.forEach((rawStep, k) => {
      if (rawStep === null || typeof rawStep !== "object" || Array.isArray(rawStep)) return
      const checkpoint = (rawStep as { checkpoint?: unknown }).checkpoint
      if (!Array.isArray(checkpoint) || checkpoint.length < 3) return
      const scarce = scarceFieldKeysOfConditions(checkpoint as WhenConditionV1[])
      if (scarce.length === 0) return
      out.push({
        kind: "script",
        path: `intent:${id}:script:${k}.checkpoint`,
        message: `checkpoint stacks ${checkpoint.length} conjuncts including the scarce condition(s) ${scarce.join(", ")}: a gate this tight rarely holds on the decision point that reaches the step, so the script idles instead of advancing (the 2026-09-30 probe's ds/d7 tree failed such a checkpoint 113/120 times and advanced only 4 times) — keep "the previous step landed" observations (energy reached / aura applied) and move scarce conditions into the step's then`,
      })
    })
  }
  return out
}

// ── ⑪ defId↔reason 一致性（2026-10-05，advisory；判据见文件头 ⑪）─────────────────

/**
 * ⑪ 的卡名词表（**每次建表一次**，按 card-face 表对象缓存；表本身在 card-face-table.ts
 * 内已按 (srcDir, gameVersion) 缓存，故实际只建一次）。
 *
 * - `surfaceToDefId`：可用名字面 → **唯一** defId；歧义名（同名多 defId，如
 *   `千岩牢固` = 312010/133086）与长度 < 2 的名字**整体不入表**（宁漏不误判）；
 * - `surfacesOfDefId`：defId → 该卡的全部名字面（**含被弃用的歧义面**——歧义面同样
 *   证明"reason 在叫这张卡"，用它来压制误报比丢掉它更保守）；
 * - `fullNameOfDefId`：finding 文案里的展示名（取该 defId 首个名称条目）。
 */
interface CardNameIndex {
  surfaceToDefId: ReadonlyMap<string, number>
  surfacesOfDefId: ReadonlyMap<number, string[]>
  fullNameOfDefId: ReadonlyMap<number, string>
}

const CARD_NAME_INDEX_CACHE = new WeakMap<CardFaceTable, CardNameIndex | null>()

/**
 * 名字面的切分符：数据包 JSDoc 名的「**类别前缀：真名**」形态（`元素共鸣：热诚之火`、
 * `元素幻变：超导祝佑`）。LLM 在 reason 里写的是**真名那一半**（实测
 * `output/opp-estimate-plan-ab-20261004` 的 4.6 闸：prompt 与牌表都写
 * `331302 元素共鸣：热诚之火`，reason 写「热诚之火」），故前缀后的尾段一并作为名字面
 * （唯一性判据不放松：与任何别的卡撞名 ⇒ 整体弃用）。
 *
 * ⚠️ **`·` 形态的尾段刻意不收**（2026-10-05 收窄，零误报优先）：`奇瑰之汤·鼓舞` /
 * `超导祝佑·极寒` / `焕光追影弹·火` 的尾段是**通用词**（`鼓舞`/`宁静`/`安神`/`疗愈`/
 * `极寒`…），会与散文/战斗状态名撞车——952 份真实归档计划里 `鼓舞领域`（班尼特天赋
 * 生成的战斗状态名）被读成卡 `333026 奇瑰之汤·鼓舞` 是最高频的单一误报源（同口径下
 * `·` 尾段入表多 11 条假阳）。
 */
const CARD_NAME_SPLIT_RE = /[：:]/

/** 名字面的最小长度（文件头 ⑪：长度 < 2 的名字在散文里等同于普通字，不收） */
const CARD_NAME_MIN_LEN = 2

/** 单张卡的名字面 = 全名 + 各切分符后的尾段（去重、长度 < 2 者剔除） */
function cardNameSurfacesOf(name: string): string[] {
  const out = [name, ...name.split(CARD_NAME_SPLIT_RE).slice(1)]
  return [...new Set(out)].filter((s) => s.length >= CARD_NAME_MIN_LEN)
}

function buildCardNameIndex(face: CardFaceTable): CardNameIndex | null {
  // 只收 **card** 类别：⑪ 的两个引用槽位（`holdP.<defId>` / `then.card_def_id`）在语义上
  // 都是"手牌/打出的牌"，而技能/状态/召唤物的名字（`普通攻击`、`护盾` 一类）在 reason
  // 散文里大量作为普通词出现 ⇒ 纳入必生误报（宁窄不宽）。
  const entries = (face.faceNames?.() ?? []).filter((e) => e.kind === "card")
  if (entries.length === 0) return null
  const all = new Map<string, Set<number>>()
  const surfacesOfDefId = new Map<number, string[]>()
  const fullNameOfDefId = new Map<number, string>()
  for (const e of entries) {
    if (!fullNameOfDefId.has(e.defId)) fullNameOfDefId.set(e.defId, e.name)
    const surfaces = cardNameSurfacesOf(e.name)
    surfacesOfDefId.set(e.defId, [...new Set([...(surfacesOfDefId.get(e.defId) ?? []), ...surfaces])])
    for (const s of surfaces) all.set(s, new Set([...(all.get(s) ?? []), e.defId]))
  }
  const surfaceToDefId = new Map<string, number>()
  for (const [s, ids] of all) if (ids.size === 1) surfaceToDefId.set(s, [...ids][0])
  if (surfaceToDefId.size === 0) return null
  return { surfaceToDefId, surfacesOfDefId, fullNameOfDefId }
}

/**
 * 词表取数（缺省/空表/表不提供 `faceNames`（旧测试桩、结构子集）/card 类别无名 ⇒ null）。
 * null ⇒ ⑪ 整类静默——**环境故障不得读成模型的错误**（与 ④⑧ 的降级口径同源）。
 */
function cardNameIndexOf(face: CardFaceTable | undefined): CardNameIndex | null {
  if (face === undefined || face.size === 0) return null
  const cached = CARD_NAME_INDEX_CACHE.get(face)
  if (cached !== undefined) return cached
  const built = buildCardNameIndex(face)
  CARD_NAME_INDEX_CACHE.set(face, built)
  return built
}

/**
 * ⑪ 的引用腿：一条规则里**机械引用某张卡**的槽位，逐槽位标 `kind`：
 * - `kind="holdP"`：when 条件 `opp.estimate.holdP.<defId>`（**事故现场，默认唯一可成案
 *   的引用侧**；anyOf 组成员同扫——成员也是合取要求之一，与 ⑨ 的引用腿同口径）；
 * - `kind="then"`：then 的 `card_def_id`（**默认只进引用集、不单独成案**，理由见
 *   `reasonDefIdFindings` 与 `PlanLintOptions.reasonDefIdThenCard`：实测同语料多 84 条、
 *   全是语境式假阳）。
 * 同一 defId 的多处引用只留**首个**（finding 文案给一个可定位的 path）。
 */
function cardRefsOfRule(rule: DecisionRuleV1, path: string): Array<{ defId: number; path: string; kind: "holdP" | "then" }> {
  const out: Array<{ defId: number; path: string; kind: "holdP" | "then" }> = []
  const then = rule.then as { card_def_id?: unknown } | undefined
  if (typeof then?.card_def_id === "number") out.push({ defId: then.card_def_id, path: `${path}.then.card_def_id`, kind: "then" })
  // 方向一（`thenFallbacks`）：备选动作同样引用卡牌，纳入引用集（与主 then 同口径）。
  if (Array.isArray(rule.thenFallbacks)) {
    rule.thenFallbacks.forEach((option, j) => {
      const fallbackThen = option?.then as { card_def_id?: unknown } | undefined
      if (typeof fallbackThen?.card_def_id === "number") {
        out.push({ defId: fallbackThen.card_def_id, path: `${path}.thenFallbacks[${j}].then.card_def_id`, kind: "then" })
      }
    })
  }
  const visit = (c: WhenConditionV1, p: string): void => {
    if (isAnyOfWhenCondition(c)) {
      c.anyOf.forEach((m, i) => visit(m, `${p}.anyOf[${i}]`))
      return
    }
    const m = /^opp\.estimate\.holdP\.(\d+)$/.exec(c.field)
    if (m) out.push({ defId: Number(m[1]), path: p, kind: "holdP" })
  }
  ;(rule.when ?? []).forEach((c, i) => visit(c, `${path}.when[${i}]`))
  const seen = new Set<number>()
  return out.filter((r) => (seen.has(r.defId) ? false : (seen.add(r.defId), true)))
}

/**
 * ⑪ 转译（2026-10-05；判据见文件头 ⑪）。**逐规则**判定：
 *
 * 1. 取该规则的引用腿（`cardRefsOfRule`）——没有**可成案**的引用侧 ⇒ 跳过；
 * 2. reason 里命中词表的**全部**名字面 → 按"最长名优先"剔除真子串（`超导祝佑·极寒`
 *    vs `超导祝佑` 这类前缀复用只按最长名报），再剔除**本规则引用到的**任何 defId
 *    与**全树任何规则引用到的**卡 defId（后者 = 全树级抑制：reason 提到树里本来就在用
 *    的牌属于正常上下文，不构成错标证据——纯收窄，只减不增）；
 * 3. 余下的命中即"另一张卡的名"；对每个**可成案**引用：若 reason 命中**该卡自己的任何
 *    名字面** ⇒ 一致，不报（宁漏）；该卡在词表里查不到（未知 defId / 无名 / 单字名）
 *    ⇒ 无从校验，不报；两条都过才报一条 finding；
 * 4. path = `<规则键>.reason`（与 validate 的 reason 路径口径、⑧ 的 path 口径一致）。
 *
 * **可成案引用侧 = `holdP`**（`thenCardReportable` 为真时并入 then 的 `card_def_id`）。
 * 实测依据（952 份真实归档计划 / 1024 棵 GamePlan 树，见交付报告）：把 then.card_def_id
 * 也当可成案侧时，**额外**产出 84 条 finding（遍布 71 份计划）**全部**是"reason 用别的卡
 * 解释这次行动的语境"一类假阳（如「0费对自己出战造成1点物理伤害：触发老兵的容颜/逐影猎人
 * 的受伤效果」的 then 就是 332037 自己；「0-cost ally that seeds 清洁工作」的 then 就是那张
 * 支援）；而 holdP 侧在同一语料只产出 **1** 条 —— 正是 REPORT §5.2 的 4.6 事故
 * （`shuizao.est.json` rules[22]：`holdP.332037` 噔噔！ vs reason「热诚之火」331302）。
 *
 * 全部 warning 级、绝不阻断落盘（lint 全家同纪律）；message 英文。
 */
function reasonDefIdFindings(plan: GamePlanV1, ctx?: PlanLintContext, thenCardReportable = false): PlanLintFinding[] {
  const index = cardNameIndexOf(ctx?.cardFace)
  if (index === null) return []
  // 全树引用集（⑨ 的同一取数面；holdP 槽位不在其内 ⇒ 仍以规则级 refs 兜住）
  const planRefs = new Set(planCardReferences(plan).keys())
  const out: PlanLintFinding[] = []
  const check = (rule: DecisionRuleV1, path: string): void => {
    const reason = rule.reason
    if (typeof reason !== "string" || reason === "") return
    const refs = cardRefsOfRule(rule, path)
    const reportable = refs.filter((r) => r.kind === "holdP" || thenCardReportable)
    if (reportable.length === 0) return
    const refIds = new Set(refs.map((r) => r.defId))
    const matched = [...index.surfaceToDefId]
      .filter(([name]) => reason.includes(name))
      .map(([name, defId]) => ({ name, defId }))
    const maximal = matched.filter((m) => !matched.some((o) => o.name.length > m.name.length && o.name.includes(m.name)))
    const hits = new Map<number, string>()
    for (const m of maximal) {
      if (refIds.has(m.defId) || planRefs.has(m.defId)) continue
      const prev = hits.get(m.defId)
      if (prev === undefined || m.name.length > prev.length) hits.set(m.defId, m.name)
    }
    if (hits.size === 0) return
    const hitNames = [...hits].sort((a, b) => a[0] - b[0])
    const shown = hitNames.slice(0, 3).map(([id, n]) => `${n} (${id})`)
    const more = hitNames.length > 3 ? ` and ${hitNames.length - 3} more` : ""
    for (const ref of reportable) {
      const refSurfaces = index.surfacesOfDefId.get(ref.defId) ?? []
      if (refSurfaces.length === 0) continue
      if (refSurfaces.some((s) => reason.includes(s))) continue
      const refName = index.fullNameOfDefId.get(ref.defId) ?? ""
      out.push({
        kind: "reason-defid",
        path: `${path}.reason`,
        message: `the reason names ${shown.join(", ")}${more}, but this rule's card reference at ${ref.path} is defId ${ref.defId}${refName !== "" ? ` "${refName}"` : ""} and the reason never names that card — the stated basis and the mechanically referenced defId disagree (this is exactly the 2026-10-04 slippage: an estimate gate referenced holdP.332037 "噔噔！" while its reason argued from 331302 "元素共鸣：热诚之火", so it defended the wrong card and every existing check passed). Make the two agree: fix the defId at ${ref.path}, or rewrite the reason so it names the card the rule actually uses. advisory lint, it never blocks the plan`,
      })
    }
  }
  for (const chain of chainsOf(plan)) {
    chain.rules.forEach((rule, i) => check(rule, `${chain.path}[${i}]`))
  }
  // V2 意图局部规则（V1 树该键缺省 ⇒ 整段不执行；枚举口径同 ⑨）
  const intents = (plan as unknown as { intents?: Array<{ rules?: DecisionRuleV1[] }> }).intents
  ;(intents ?? []).forEach((intent, k) => {
    ;(intent.rules ?? []).forEach((rule, i) => check(rule, `intents[${k}].rules[${i}]`))
  })
  return out
}

// ── ⑫ estimate 盲区（2026-10-05，advisory；判据见文件头 ⑫）─────────────────────

/**
 * ⑫ 的 threat 族「防守信号」字段（**纯板面/费用侧**上界——结构上不含对手手牌内容）：
 * `burstReady` / `burstP` / `lethalP` / `maxDamage`（`opp.threat.*` 词表见 fields.ts；
 * `maxDamageAfterSwitch` 与 `lethal == true` 的显式写法**不在**信号面，见
 * `blindspotThreatSignalOf` 的注释）。
 */
const BLINDSPOT_THREAT_FIELDS: readonly string[] = [
  "opp.threat.burstReady",
  "opp.threat.burstP",
  "opp.threat.lethalP",
  "opp.threat.maxDamage",
]

/**
 * ⑫ 触发腿（一）：when 是否命中 threat 族防守信号；命中 ⇒ 返回信号清单（finding 文案用），
 * 否则 null。
 *
 * 信号面（**按裁定口径取并集**）：
 * - `opp.threat.lethal == false` **显式写出**（只认布尔 `false`；validate H11 已把字面量
 *   字符串 `"false"` 拒收，故 lint 不做同化）；
 * - 引用上面 4 个 threat 字段**任一**（任意 op / 任意值——「用 burst 族当防守依据」本身就是
 *   本类要盯的形态）。
 *
 * ⚠️ 信号面的两个边界（实测口径，2026-10-05）：
 * - `opp.threat.lethal == true` **单独**不算信号（那是 4.5 型斩杀防守，其依据已由 `lethal`
 *   上界本身给出）——实测 `shuizao.est.json` / `shuizao.ctrl.json` / `single.0-vs-1.r0.json`
 *   的防守规则全是 `lethal == true` 单字段 ⇒ ⑫ 命中 **0**；
 * - 但 `lethal == true` **与**上面 4 字段任一**同时**出现 ⇒ 按并集命中（这类规则仍在用
 *   burst/lethalP 族当防守依据，文案成立）。
 * `allWhenAtoms`（⑨ 的枚举点）保证 anyOf 组成员同扫。
 */
function blindspotThreatSignalOf(when: readonly WhenConditionV1[] | undefined): string | null {
  const out: string[] = []
  for (const atom of allWhenAtoms(when)) {
    if (atom.field === "opp.threat.lethal" && atom.op === "==" && atom.value === false) out.push("opp.threat.lethal == false")
    else if (BLINDSPOT_THREAT_FIELDS.includes(atom.field)) out.push(atom.field)
  }
  return out.length > 0 ? [...new Set(out)].join(", ") : null
}

/**
 * ⑫ 的「已含 estimate 腿」判据：when 全文（anyOf 递归）出现任何 `opp.estimate.*`——
 * `field` 前缀命中，或**字符串 `value` 里的 `$` 动态引用**命中（`$opp.estimate.holdP.<id>`
 * 一类）。命中 ⇒ 该规则已有 estimate 腿，不报。
 */
function hasEstimateReference(when: readonly WhenConditionV1[] | undefined): boolean {
  for (const atom of allWhenAtoms(when)) {
    if (atom.field.startsWith("opp.estimate.")) return true
    const v = atom.value
    if (typeof v === "string" && v.includes("opp.estimate.")) return true
  }
  return false
}

/**
 * ⑫ 触发腿（二）：`then` 是否防守型——
 * - `switchActive`（换人承伤）⇒ 是；
 * - `playCard` 且指向**料理/治疗类**牌 ⇒ 是。判据两路（card-face-table 真值，与 ④⑨ 同源）：
 *   ① `card_tag` 归一化后为 `food`（core 实体短名，与 `hand.countWithTag` 同源）；
 *   ② `card_def_id` 可解析 ⇒ 该卡 `tags` 含 `food` **或** 字面量 `heal` 有正值
 *      （莲花酥 333003 = `barrier`+`food`、无字面 heal ⇒ 走 ①/tag 路；甜甜花酿鸡 333005 = food+heal[1]）。
 * - 其余 `action_case`（useSkill / declareEnd / elementalTuning）**不算防守**（窄口径）。
 *
 * 降级纪律：表缺失或该 defId 查不到 ⇒ **判不出**（返回 false），不打「它不是料理」的结论
 * ——宁漏不误判。`switchActive` 与 `card_tag=food` 两腿不依赖表。
 */
function isDefensiveThen(then: ActionSpecV1 | undefined, face: CardFaceTable | undefined): boolean {
  if (then === undefined) return false
  if (then.action_case === "switchActive") return true
  if (then.action_case !== "playCard") return false
  if (typeof then.card_tag === "string" && then.card_tag.toLowerCase() === "food") return true
  const defId = then.card_def_id
  if (typeof defId !== "number") return false
  const d = face?.get(defId)
  if (d === undefined) return false
  return d.tags.some((t) => t.toLowerCase() === "food") || d.heal.some((n) => n > 0)
}

/**
 * ⑫ 转译（2026-10-05；判据见文件头 ⑫）。**逐规则**判定，三条同时成立才报：
 * ① threat 族防守信号命中；② then 防守型；③ when 全文不含任何 `opp.estimate.*`。
 *
 * 豁免（整树级，先判）：`context.opponent.kind` 不是 `mirror` / `known_deck`（= `unknown_deck`
 * 或缺失/未知形态）⇒ 整类静默——未注入对手牌表时 `opp.estimate.*` 恒 undefined，结构上
 * 不可用，报它就是让模型去补一个填不了的字段。
 *
 * path = `<规则键>.when`（缺的那条腿在 when 上，与 ⑪ 的 `.reason` 分工不同）；
 * 全部 warning 级、绝不阻断落盘（lint 全家同纪律）；message 英文。
 */
function estimateBlindspotFindings(plan: GamePlanV1, ctx?: PlanLintContext): PlanLintFinding[] {
  const kind = (plan.context as { opponent?: { kind?: unknown } } | undefined)?.opponent?.kind
  if (kind !== "mirror" && kind !== "known_deck") return []
  const face = ctx?.cardFace
  const out: PlanLintFinding[] = []
  const check = (rule: DecisionRuleV1, path: string): void => {
    const signal = blindspotThreatSignalOf(rule.when)
    if (signal === null) return
    if (!isDefensiveThen(rule.then, face)) return
    if (hasEstimateReference(rule.when)) return
    out.push({
      kind: "estimate-blindspot",
      path: `${path}.when`,
      message: `defensive rule with no opp.estimate.* leg — this gate fires off the threat family only (${signal}), which is pure board/cost-side: it structurally contains no hand content, so it cannot see the hidden damage-boost or response cards that decide whether the defense is actually needed (the 2026-10-04/05 R4 drafts kept writing exactly this shape — e.g. opp.threat.burstReady == true AND opp.threat.lethal == false => play 莲花酥 — with the estimate conjunct silently dropped, and four rounds of prompt-side tightening moved the failure mode without moving adoption). Conjoin an estimate term, e.g. {"field": "opp.estimate.holdP.<opponent damage-boost card defId>", "op": ">=", "value": 0.2} or {"field": "opp.estimate.response.burst", "op": ">=", "value": 0.3}: holdP / response.* are hand-level reads and do not depend on which opponent character is active, so they stay usable when the opponent's active is unknown. advisory lint, it never blocks the plan`,
    })
  }
  for (const chain of chainsOf(plan)) {
    chain.rules.forEach((rule, i) => check(rule, `${chain.path}[${i}]`))
  }
  // V2 意图局部规则（V1 树该键缺省 ⇒ 整段不执行；枚举口径同 ⑨⑪）
  const intents = (plan as unknown as { intents?: Array<{ rules?: DecisionRuleV1[] }> }).intents
  ;(intents ?? []).forEach((intent, k) => {
    ;(intent.rules ?? []).forEach((rule, i) => check(rule, `intents[${k}].rules[${i}]`))
  })
  return out
}

// ── ⑬ estimate 腿真 0（2026-10-05，advisory；判据见文件头 ⑬）───────────────────

/** ⑬ 的 estimate 腿引用（when 内的原子条件；`inAnyOf` = 是否落在 anyOf 组内，决定 finding 措辞） */
interface EstimateAtomRef {
  field: string
  op: string
  value: unknown
  inAnyOf: boolean
  path: string
}

/**
 * ⑬ 的 when 扫描：抽出**全部** `opp.estimate.*` 原子条件（anyOf 递归，带原子路径与
 * `inAnyOf` 标记——「恒假的合取项在顶层 ⇒ 整条规则死」与「anyOf 的一个析取项死」必须分开
 * 措辞，前者是可靠的死规则结论，后者还要看同组其他成员）。
 *
 * `value` 里的 `$opp.estimate.*` 动态引用**不在这里判**：方向取决于外层比较的另一侧
 * （静态不可确定）⇒ 宁漏（见 `requiresPositiveValue`）。
 */
function estimateAtomsOf(when: readonly WhenConditionV1[] | undefined, base: string): EstimateAtomRef[] {
  const out: EstimateAtomRef[] = []
  const visit = (c: WhenConditionV1, p: string, inAnyOf: boolean): void => {
    if (c === null || typeof c !== "object") return
    if (isAnyOfWhenCondition(c)) {
      if (Array.isArray(c.anyOf)) c.anyOf.forEach((m, i) => visit(m, `${p}.anyOf[${i}]`, true))
      return
    }
    if (typeof c.field !== "string" || !c.field.startsWith("opp.estimate.") || typeof c.op !== "string") return
    out.push({ field: c.field, op: c.op, value: c.value, inAnyOf, path: p })
  }
  if (Array.isArray(when)) when.forEach((c, i) => visit(c, `${base}[${i}]`, false))
  return out
}

/**
 * ⑬ 的比较方向判据：该比较是否**要求字段值 > 0**（真 0 ⇒ 恒假）。只认字面量数值
 * （`$field` 动态引用 / 非数值 ⇒ false = 不判，宁漏）：
 * - `>=` / `>`：value > 0 才算要求（`>= 0` 恒真、负阈值恒真 ⇒ 不算）；
 * - `==`：value !== 0 才算（`== 0` 是「期待为零」，0 满足 ⇒ 不算）；
 * - `!=`：value === 0 才算（`!= 0` = 要求非零 ⇒ 恒假；`!= x`（x≠0）被 0 满足 ⇒ 不算）；
 * - `<=` / `<`：0 满足 ⇒ 不算。
 */
function requiresPositiveValue(op: string, value: unknown): boolean {
  if (typeof value !== "number" || !Number.isFinite(value)) return false
  switch (op) {
    case ">=":
    case ">":
      return value > 0
    case "==":
      return value !== 0
    case "!=":
      return value === 0
    default:
      return false
  }
}

/**
 * ⑬ 的对手牌表（defId → 副本数；`null` = 无真值 ⇒ 整类静默）：
 * `known_deck` 用对手 `deckCode`；`mirror` 用己方 `deckCode`（镜像赛制 = 对手跑同一套牌）；
 * `unknown_deck` / 缺失 / 解码抛错 / 解出空表 ⇒ null。解码 = `DEFAULT_ASSETS_MANAGER.decode`
 * （= `staticDecode`，纯本地静态数据、零网络，与 batch-runner 注入的 opponentDeckCards 同域）。
 */
function opponentDeckCopiesOf(plan: GamePlanV1): ReadonlyMap<number, number> | null {
  const ctx = plan.context as { deckCode?: unknown; opponent?: { kind?: unknown; deckCode?: unknown } } | undefined
  const opp = ctx?.opponent
  const code =
    opp?.kind === "known_deck"
      ? (typeof opp.deckCode === "string" ? opp.deckCode : "")
      : opp?.kind === "mirror"
        ? (typeof ctx?.deckCode === "string" ? ctx.deckCode : "")
        : ""
  if (code === "") return null
  try {
    const decoded = DEFAULT_ASSETS_MANAGER.decode(code) as { cards?: unknown } | undefined
    const cards = decoded?.cards
    if (!Array.isArray(cards)) return null
    const counts = new Map<number, number>()
    for (const c of cards) if (typeof c === "number") counts.set(c, (counts.get(c) ?? 0) + 1)
    return counts.size > 0 ? counts : null
  } catch {
    return null
  }
}

/** ⑬ 的桶 → 全局回应组 defIds（与 `opp-estimate.ts` 的 `bucketOf` **同一来源**） */
function responseBucketCardsOf(bucket: ResponseBucketName): readonly number[] {
  const key = buildKeyResponseCardDefinitionIds()
  switch (bucket) {
    case "heal":
      return key.healCards
    case "diceFix":
      return key.diceFixCards
    case "swap":
      return key.swapCards
    case "burst":
      return key.burstEnableCards
  }
}

/**
 * ⑬ 的「真 0」判据：该 `opp.estimate.*` 字段在**对手牌表**上是否结构性恒 0；
 * 恒 0 ⇒ 返回原因描述（finding 文案用），否则 null。
 *
 * 三支（与 `opp-estimate.ts` 的求值面逐条对应）：
 * - `response.<bucket>`：桶 = 全局回应组 ∩ 牌表剩余副本；牌表里 0 张该桶卡 ⇒ 恒 0；
 * - `remaining.<cat>`：类别余量只由牌表卡累加；牌表 0 张该类别 ⇒ 恒 0；
 * - `holdP.<defId>`：底数 = 该 defId 的剩余副本；不在牌表 ⇒ 恒 0。
 * 词表外的桶/类别 / 形态不符 ⇒ null（判不出，宁漏）。
 */
function trueZeroReasonOf(field: string, deck: ReadonlyMap<number, number>): string | null {
  const m = /^opp\.estimate\.(response|remaining|holdP)\.(.+)$/.exec(field)
  if (m === null) return null
  const family = m[1]
  const rest = m[2]
  if (family === "response") {
    if (!(RESPONSE_BUCKETS as readonly string[]).includes(rest)) return null
    const hits = responseBucketCardsOf(rest as ResponseBucketName).filter((id) => (deck.get(id) ?? 0) > 0)
    if (hits.length === 0) return `the "${rest}" response bucket matches 0 cards in their deck list (bucket = global response group ∩ their deck list, so this readout is structurally 0)`
    return null
  }
  if (family === "remaining") {
    if (!(ESTIMATE_CATEGORIES as readonly string[]).includes(rest)) return null
    const has = [...deck.keys()].some((id) => classifyCardCategoryFromStaticPriors(id) === rest)
    if (!has) return `their deck list holds 0 "${rest}" cards (the remaining pool is summed over their deck list only, so this readout is structurally 0)`
    return null
  }
  if (!/^\d+$/.test(rest)) return null
  const defId = Number(rest)
  if ((deck.get(defId) ?? 0) === 0) return `defId ${defId} is not in their deck list (holdP is computed over their deck list only, so it is structurally 0)`
  return null
}

/**
 * ⑬ 转译（2026-10-05；判据见文件头 ⑬）。**逐规则、逐 estimate 原子**判定：
 * ① 该原子的比较方向要求值 > 0；② 该字段在对手牌表上结构性恒 0 ⇒ 报一条 finding
 * （path = 该原子的定位键 `<规则键>.when[i]` / `…when[i].anyOf[j]`，模型可直接改那一行）。
 *
 * 措辞按 `inAnyOf` 分流：顶层合取项 ⇒ 「整条规则永不开火」（可靠结论）；anyOf 组内 ⇒
 * 「该析取项永假，组内存活与否看同组其他成员」。
 *
 * 牌表不可得（unknown_deck / 缺 deckCode / 解码失败）⇒ 整类静默——无真值不判。
 * 全部 warning 级、绝不阻断落盘（lint 全家同纪律）；message 英文。
 */
function estimateLegTrueZeroFindings(plan: GamePlanV1): PlanLintFinding[] {
  const deck = opponentDeckCopiesOf(plan)
  if (deck === null) return []
  const out: PlanLintFinding[] = []
  const check = (rule: DecisionRuleV1, path: string): void => {
    for (const atom of estimateAtomsOf(rule.when, `${path}.when`)) {
      if (!requiresPositiveValue(atom.op, atom.value)) continue
      const reason = trueZeroReasonOf(atom.field, deck)
      if (reason === null) continue
      const deadNote = atom.inAnyOf
        ? "this disjunct can never be true, so the anyOf group survives only if another member is satisfiable"
        : "this is a top-level conjunct, so the whole rule can never fire on this deck"
      out.push({
        kind: "estimate-leg-true-zero",
        path: atom.path,
        message: `estimate leg is structurally always 0 on the injected opponent deck — ${reason}; the comparison (${atom.field} ${atom.op} ${String(atom.value)}) can therefore never hold, and ${deadNote} (2026-10-05 evidence: an R5 draft wrote opp.estimate.response.burst >= 0.3 against a deck with 0 burst cards — 0/352 paired games ever fired it, while its sibling rule's holdP leg on a card the deck really holds fired 124 times). Fix by pointing the leg at a card or bucket their deck list actually holds (the list is injected at draft time: pick a damage-boost card for holdP, or a bucket their deck has for response.*), or drop this conjunct. advisory lint, it never blocks the plan`,
      })
    }
  }
  for (const chain of chainsOf(plan)) {
    chain.rules.forEach((rule, i) => check(rule, `${chain.path}[${i}]`))
  }
  // V2 意图局部规则（V1 树该键缺省 ⇒ 整段不执行；枚举口径同 ⑨⑪⑫）
  const intents = (plan as unknown as { intents?: Array<{ rules?: DecisionRuleV1[] }> }).intents
  ;(intents ?? []).forEach((intent, k) => {
    ;(intent.rules ?? []).forEach((rule, i) => check(rule, `intents[${k}].rules[${i}]`))
  })
  return out
}

/**
 * ⑤ 重复模式转译：pattern-stats 的 PatternIssue → PlanLintFinding。
 * path 取该 issue 的首个 ruleRef（与 ruleVerdicts/patch 的寻址键同域）。
 *
 * 内部始终带 `issuePatterns` 以便精准过滤；P2 克隆键默认已纳入旗标写侧。
 * V3 只对 P2/P3 风格观测打 advisory；合法联合骰闸、残骰站位/早结束与互斥 split
 * 分支直接豁免，其余 P1/P1b/P4/P5 保持 blocking。
 */
/** pattern-stats 的 ruleRef → 当前树规则（仅本模块需要的 global/phase/intent 三域）。 */
function patternRuleMapOf(plan: GamePlanV1): Map<string, DecisionRuleV1> {
  const out = new Map<string, DecisionRuleV1>()
  for (const rule of plan.rules ?? []) out.set(`global:${rule.priority}`, rule)
  for (const phase of plan.phases ?? []) {
    for (const rule of phase.rules ?? []) out.set(`phase:${phase.phaseId}:${rule.priority}`, rule)
  }
  const intents = (plan as unknown as { intents?: Array<{ id: string; rules?: DecisionRuleV1[] }> }).intents ?? []
  for (const intent of intents) {
    for (const rule of intent.rules ?? []) out.set(`intent:${intent.id}:global:${rule.priority}`, rule)
  }
  return out
}

/** total 预算闸 + 元素支付闸共同表达“支付本动作并为后续动作预留”，不是冗余双闸。 */
function hasLegalJointDiceReservation(rule: DecisionRuleV1): boolean {
  const gates = diceGatesOf(rule.when)
  return gates.some((g) => g.total) && gates.some((g) => !g.total && g.element !== undefined)
}

function repetitionFindings(plan: GamePlanV1, v3: boolean): PlanLintFinding[] {
  const stats = collectPlanPatternStats(plan, undefined, { cloneKeyFlagWrites: true, issuePatterns: true })
  const rulesByRef = patternRuleMapOf(plan)
  return stats.issues.flatMap((issue) => {
    const rules = issue.ruleRefs.map((ref) => rulesByRef.get(ref)).filter((r): r is DecisionRuleV1 => r !== undefined)
    // 完全重叠的 split 家族统一由链级 split-rule-overlap 非阻断提示覆盖，避免
    // P2/P3/P4 再把同一事实升级成 blocking。
    if ((issue.pattern === "P2" || issue.pattern === "P3" || issue.pattern === "P4a" || issue.pattern === "P4b") && isSameSourceOverlapFamily(rules)) return []
    // split_rule 的互斥分支不是“同形克隆”：它们各自覆盖不相交的状态区间。
    if (issue.pattern === "P2" && rules.length >= 2 && rules.every((a, i) => rules.slice(i + 1).every((b) => mutuallyExclusiveSplitWhen(a.when, b.when)))) return []
    // 对手已结束后的 1–2 骰切人站位，以及对手未结束时的 3–5 骰主动早结束，
    // 都有明确的下轮先手规划语义，不是 zero-information gate 或冗余双闸。
    if ((issue.pattern === "P4a" || issue.pattern === "P4b") && rules.length > 0 && rules.every((rule) =>
      (rule.then?.action_case === "switchActive" && isPostEndResidualSwitch(validSimpleWhenConditions(rule.when))) || isProactiveEarlyEnd(rule))) return []
    // total + element+omni 的联合预留骰闸是合法预算表达；其它双闸仍照常回注。
    if (issue.pattern === "P4b" && rules.length > 0 && rules.every(hasLegalJointDiceReservation)) return []
    const tag = v3 ? advisoryTagOfPattern(issue.pattern) : undefined
    return [{
      kind: "repetition" as const,
      path: issue.ruleRefs[0] ?? "",
      message: issue.message,
      ...(tag ?? {}),
    }]
  })
}

/**
 * ⑰ 的模式编号 → 降级原因（编号来自 `pattern-stats` 的 `PlanPatternCode`）。P1/P1b/P4a/P5
 * 返回 undefined：它们是**真**冗余（逐字复制 / 真子集对 / 零选择性的 `dice.total >= 1` /
 * mulligan 空键样板），删除或 hoist 都是净收益，不回注才是损失。
 */
function advisoryTagOfPattern(pattern: PlanPatternCode | undefined): ReturnType<typeof advisoryTagOf> | undefined {
  switch (pattern) {
    case "P2": return advisoryTagOf("clone-family")
    case "P3": return advisoryTagOf("id-redundancy")
    default: return undefined
  }
}

/**
 * ⑥ 旗标链转译（2026-09-15）：pattern-stats 的 `probeSequenceChains` → PlanLintFinding。
 * 判据与 `plan:pattern-stats` 报告**同源**（同一纯函数），本函数只做文案与 path 选取；
 * path 取该 finding 的主规则 ruleRef（dead-end = 首个写侧、orphan = 首个读侧、
 * diluted = 该规则自身、inverse pair = 读 `== false` 的 fallback 侧、saturation = setup 自身）。
 *
 * 第 6 个子类 **latch**（判据 B，2026-09-20）由同源的 `probeFlagLatches` 给出：
 * 开局一次性路线锁与只读 true 的进度标记已被探针排除，这里只转译循环中段无复位
 * 死锁。`setsTurn`（回合作用域）每回合自动清零，不在判据内。
 * 顺序放在既有 5 子类**之后**（保持既有 finding 在数组中的相对次序稳定；latch 是
 * 增量读数，不得挤掉既有 findings 的回注位次）。
 */
function sequenceFindings(plan: GamePlanV1): PlanLintFinding[] {
  const probe = probeSequenceChains(plan)
  const rulesByRef = patternRuleMapOf(plan)
  const out: PlanLintFinding[] = []
  for (const d of probe.deadEnds) {
    out.push({
      kind: "sequence",
      path: d.ruleRef,
      message: `flag '${d.flag}' is set but never read — dead-end flag (write-without-read)`,
    })
  }
  for (const o of probe.orphans) {
    out.push({
      kind: "sequence",
      path: o.ruleRef,
      message: `flag '${o.flag}' is read but never set (orphan read)`,
    })
  }
  for (const ruleRef of probe.diluted) {
    out.push({
      kind: "sequence",
      path: ruleRef,
      message: "sequence field read only inside anyOf (diluted read) — make it a conjunction so the setup is actually required",
    })
  }
  for (const p of probe.inversePairs) {
    const falseRule = rulesByRef.get(p.falseRef)
    const trueRule = rulesByRef.get(p.trueRef)
    // 同源 split 的 true/false 状态分支是互斥子规则，不是重复动作的净贡献抵消。
    if (falseRule && trueRule && typeof falseRule.reason === "string" && typeof trueRule.reason === "string"
      && falseRule.reason.trim().length > 0 && falseRule.reason.trim() === trueRule.reason.trim()
      && mutuallyExclusiveSplitWhen(falseRule.when, trueRule.when)) continue
    out.push({
      kind: "sequence",
      path: p.falseRef,
      message: `same then as ${p.trueRef} but reads flag '${p.flag}' == false vs its == true (inverse-read fallback shadows the chain's net contribution)`,
    })
  }
  for (const s of probe.saturationSetups) {
    out.push({
      kind: "sequence",
      path: s.ruleRef,
      // 2026-09-15 第六轮口径升级（文案级，判据不变）：饱和闸 setup 不是"数值错误"而是
      // **统计上罕见的入口**（setup-never-fires），故给出可执行的替代形态（能量区间闸 /
      // 旗标式进展标记）；`<ref>` 渲染探针捕获的实际动态引用。
      message: `chain setup gated on resource saturation (>= "${s.value}"); this entrance is statistically rare (setup-never-fires failure mode) — prefer an energy-progress interval (e.g. energy >= 1 and energy < max) or a flag-based progress marker`,
    })
  }
  // ⑥f 判据 B：只处理探针确认仍需告警的 latch；一次性路线锁已在探针内排除。
  for (const l of probeFlagLatches(plan)) {
    const f: PlanLintFinding = {
      kind: "sequence",
      path: l.ruleRef,
      message: `flag '${l.flag}' is latched true but never reset (write-true-without-false) — game-scope flags have no reset path (only turn-scope flags are cleared each round), so once set it stays true for the rest of the game; keep it only if the latch is intended`,
    }
    // probeFlagLatches 已排除开局一次性路线锁；返回的是循环中段无复位死锁，
    // 因而即使 evolutionV3 打开也必须保留回注。
    out.push(f)
  }
  return out
}

// ── ④ 卡面数值校核（2026-09-08）─────────────────────────────────────────
// 纯机械比对：骰子闸 vs 费用、HP 阈值 vs 上限、damage_min vs 字面量基础伤害。
// 真值唯一来源 = card-face-table（@gi-tcg/data 源码静态扫描，零网络）。
// 不重复 validate 的存在性检查；dynamic 伤害与反应加成算术不在范围内。

interface NormalizedCosts {
  byElement: Map<string, number>
  /**
   * 骰子总费（元素+无色+同色+万能；不含充能）。
   * 注：card-face-table 的 `costsOf` 只认 `costVoid/cost<Element>/costSame/costEnergy`
   * （core `SkillBuilderWithCost`，见 packages/core/src/builder/skill.ts:1359-1385），
   * 不存在 `costLegend` ⇒ 秘传费本就不进本表，"legend" 不是可出现的元素名。
   */
  diceTotal: number
  /** 展示文本，与 deck-detail 的费用渲染同源（英文标识，如 "3electro+2energy"；零费 = "0"） */
  text: string
}

/** 计划 skill_type → @gi-tcg/data 源码 `.type(...)` 短名（card-face-table.skillOfType 口径） */
const SOURCE_SKILL_TYPE_BY_PLAN_NAME: Record<string, string> = {
  normal_attack: "normal",
  elemental_skill: "elemental",
  burst: "burst",
  // 旧计划/旧锚点仍可能写两值形态（兼容）
  normal: "normal",
  elemental: "elemental",
}

function normalizeCosts(costs: readonly CardFaceCost[]): NormalizedCosts {
  const byElement = new Map<string, number>()
  let diceTotal = 0
  for (const c of costs) {
    byElement.set(c.element, (byElement.get(c.element) ?? 0) + c.count)
    // 只排除充能费（秘传费不在此表：builder 无 costLegend，见接口注记）
    if (c.element !== "energy") diceTotal += c.count
  }
  // 费用展示与 deck-detail 同源（元素标识直出；零费渲染为 "0"）
  const text = costs.map((c) => `${c.count}${c.element}`).join("+")
  return { byElement, diceTotal, text: text || "0" }
}

/** 行动牌费用：源码事实表唯一来源；空费用（0 费或无该卡）返回 null（跳过校核） */
function cardCostsOf(defId: number, ctx: PlanLintContext): NormalizedCosts | null {
  const def = ctx.cardFace?.get(defId)
  if (def && def.kind === "card" && def.costs.length > 0) return normalizeCosts(def.costs)
  return null
}

/**
 * 角色指定类型技能的**全部变体**（同类型可多个：纳西妲两个元素战技
 * 17032 3草 / 17033 5草；纯水精灵 22012 3水 / 22013 5水）。
 * skill_type 经 SOURCE_SKILL_TYPE_BY_PLAN_NAME 映射到源码 `.type(...)` 短名后
 * 查 card-face-table.skillsOf（费用与基础伤害同源，零网络）。
 *
 * **P2（2026-09-19 第二波，与锚点机检同修）**：排除 `prepared === true` 的变体——
 * 它们是准备状态在**本角色下次行动**自动结算的**另一个 defId**（早柚 15074 风风轮舞踢、
 * 深渊使徒 22035 涟锋旋刃），不该进入源技能的“同类型全变体最宽松匹配”窗口；旧口径
 * 会让 dynamic 的后续技能稀释整条腿（damage_min 多大都不报）。全被排除时回落全集
 * （避免整腿消失）。
 */
function skillVariantsOf(charDefId: number, skillType: string, ctx: PlanLintContext): CardFaceDef[] {
  const sourceType = SOURCE_SKILL_TYPE_BY_PLAN_NAME[skillType] ?? skillType
  const sameType = (ctx.cardFace?.skillsOf(charDefId) ?? []).filter((d) => d.skillType === sourceType)
  const notPrepared = sameType.filter((d) => d.prepared !== true)
  return notPrepared.length > 0 ? notPrepared : sameType
}

/** 精确技能变体（then.skill_def_id 指名；非 skill 类别或查不到返回 undefined） */
function exactSkillVariantOf(skillDefId: number, ctx: PlanLintContext): CardFaceDef | undefined {
  const def = ctx.cardFace?.get(skillDefId)
  return def?.kind === "skill" ? def : undefined
}

/** useSkill 的变体解析结果：精确指名（skill_def_id）或同类型全变体（skill_type） */
interface UseSkillFace {
  variants: CardFaceDef[]
  /** 消息主体（`skill #17033 (character 1703)` / `skill elemental_skill (character 1703)`） */
  subject: string
}

/**
 * useSkill 的变体集合：`skill_def_id` 优先（精确变体，不再最宽松展开）；否则按
 * `when` 推导持有者 + `skill_type` 取同类型全变体。都解析不出返回 null（跳过）。
 */
function useSkillFaceOf(spec: ActionSpecV1, when: readonly WhenConditionV1[] | undefined, ctx: PlanLintContext): UseSkillFace | null {
  const owner = skillOwnerOf(when)
  if (spec.skill_def_id !== undefined) {
    const def = exactSkillVariantOf(spec.skill_def_id, ctx)
    if (!def) return null
    return { variants: [def], subject: `skill #${spec.skill_def_id}${owner !== null ? ` (character ${owner})` : ""}` }
  }
  if (spec.skill_type === undefined || owner === null) return null
  return { variants: skillVariantsOf(owner, spec.skill_type, ctx), subject: `skill ${spec.skill_type} (character ${owner})` }
}

/** 有费用声明的变体费用（空费用 = 未声明费用 / prepared 变体，不参与费用腿） */
function costedVariantsOf(variants: readonly CardFaceDef[]): NormalizedCosts[] {
  return variants.filter((d) => d.costs.length > 0).map((d) => normalizeCosts(d.costs))
}

/** 角色卡面 HP 上限：源码事实表唯一来源；无该角色返回 undefined（跳过校核） */
function maxHpOf(defId: number, ctx: PlanLintContext): number | undefined {
  return ctx.cardFace?.get(defId)?.health
}

interface DiceGate {
  field: string
  /** `dice.<e>+omni` 形态的元素名 */
  element?: string
  total: boolean
  /** 满足该闸所需的最小骰数（`>` 时 +1） */
  min: number
}

function diceGatesOf(when: readonly WhenConditionV1[] | undefined): DiceGate[] {
  const out: DiceGate[] = []
  // F4：anyOf 组整组跳过（骰子闸无法在析取内表达；组内成员不当独立闸判定）
  for (const c of validSimpleWhenConditions(when)) {
    if (c.op !== ">=" && c.op !== ">") continue
    const v = numeric(c)
    if (v === null) continue
    const min = c.op === ">" ? v + 1 : v
    if (c.field === "dice.total") {
      out.push({ field: c.field, total: true, min })
      continue
    }
    const m = /^dice\.(cryo|hydro|pyro|electro|anemo|geo|dendro)\+omni$/.exec(c.field)
    if (m) out.push({ field: c.field, element: m[1], total: false, min })
  }
  return out
}

interface GateComparison {
  direction: "under" | "over"
  /** 触发判定的变体所需骰数 */
  need: number
  /** 触发判定的变体费用（消息文本用） */
  costs: NormalizedCosts
}

/**
 * 骰子闸 × 同类型全变体（最宽松判定，不误报优先）：闸能支付**任一**变体
 * （`min ≥ 该变体所需骰`）即不报；连最便宜的变体都付不起 → under（报最便宜变体）；
 * 连最贵的变体都被闸超出 → over（报最贵变体）。
 * 单变体时与旧 compareGate 逐分支等价。
 */
function compareGateVariants(gate: DiceGate, variants: readonly NormalizedCosts[]): GateComparison | null {
  const needs = variants.map((costs) => ({
    costs,
    need: gate.total ? costs.diceTotal : (costs.byElement.get(gate.element!) ?? 0),
  }))
  const cheapest = needs.reduce((a, b) => (b.need < a.need ? b : a))
  const priciest = needs.reduce((a, b) => (b.need > a.need ? b : a))
  if (gate.min < cheapest.need) return { direction: "under", need: cheapest.need, costs: cheapest.costs }
  if (priciest.need > 0 && gate.min > priciest.need) return { direction: "over", need: priciest.need, costs: priciest.costs }
  return null
}

// ── c2（2026-09-19 P3）：when 里的费用修正来源 → under 降级 / 赋能跳腿 ─────────
//
// 方案 §2.2(c) c2 行 + §2.4 风险 7。目标 = 消灭「正确减费感知闸被判成费用记错」的
// 假阳性；静态费闸在减费场上的**假阴性**由 prompt 文案（b1/b3）与 reflect Note 承担
// （本批零执行行为变化）。判据一律**只读该规则自身 when 的顶层原子条件**
// （`simpleWhenConditions`：anyOf 组整组跳过，与 ③④ 的「宁漏不误判」同分工）。

/**
 * commons 手牌附着词表（单一事实源 `packages/data/src/commons.ts:181-279`）里需要**单独
 * 点名**的 defId：206 = 赋能（费用改任意骰 ⇒ 元素闸失效）。202 = 费用降低与其他减费源的
 * 归属一律经 `attachmentCostModsOf(id).deducts` 取（不在本文件硬编码语义）。
 */
const HAND_ATTACH_EMPOWER = 206

interface CostSourceEvidence {
  /** when 点名了**减费**来源（support/status 的 deduct 证据，或手牌附着 202）→ under finding 降级 informational */
  deducts: boolean
  /** when 点名了手牌附着 206（赋能：费用改任意骰）→ 元素闸整腿跳过（费型已改写，比较无意义） */
  empower: boolean
}

/**
 * 条件是否**断言该实体存在**：只认确定的布尔形态 `== true` / `!= false`（值域兼容布尔
 * 与 "true"/"false" 字面量，与 chain-stats 的 `polarityOf` 同口径）。`== false` 断言的是
 * **不存在**（如增费自检 `hand.312010.attached.201 == false`）⇒ 不算证据；数值比较
 * （`hand.countAttached.202 >= 1`）与 `$` 动态引用同样不认——宁漏降级（保留旧
 * finding），也不把"没有该来源"读成"有该来源"。
 */
function assertsSourcePresent(c: SimpleWhenConditionV1): boolean {
  const isTrue = c.value === true || c.value === "true"
  const isFalse = c.value === false || c.value === "false"
  if (c.op === "==") return isTrue
  if (c.op === "!=") return isFalse
  return false
}

/**
 * `hand.attached.<attDefId>` / `hand.<cardDefId>.attached.<attDefId>` 的**附着 defId**
 * （其余形态 null）。`hand.countAttached.<id>` 不在覆盖清单（数量字段的存在性形态不唯一，
 * 方案 §2.2(c) 只列了前两种 attached 形态——宁漏不误判）。
 */
function handAttachmentDefIdOf(field: string): number | null {
  let m = /^hand\.attached\.(\d+)$/.exec(field)
  if (m) return Number(m[1])
  m = /^hand\.(\d+)\.attached\.(\d+)$/.exec(field)
  return m ? Number(m[2]) : null
}

/**
 * 实体存在性条件引用的**修正来源 defId**：`self.supports.has.<id>` /
 * `self.active.hasStatus.<id>` / `self.characters.<n>.hasStatus.<id>`（其余形态 null）。
 * 只取 **self 侧**——对手侧 support/status 是**对手的**减费来源，不解释我方行动的费型。
 */
function costSourceDefIdOf(field: string): number | null {
  let m = /^self\.supports\.has\.(\d+)$/.exec(field)
  if (m) return Number(m[1])
  m = /^self\.active\.hasStatus\.(\d+)$/.exec(field)
  if (m) return Number(m[1])
  m = /^self\.characters\.\d+\.hasStatus\.(\d+)$/.exec(field)
  return m ? Number(m[1]) : null
}

/**
 * 扫描该规则 when 里的费用修正来源（c2 判据）。覆盖形态：
 * - **修正来源 defId**（经 `table.costModsOf(id)?.deducts`，c1 证据表）：`self.supports.has.<id>` /
 *   `self.active.hasStatus.<id>` / `self.characters.<n>.hasStatus.<id>`。`costModsOf` 是**可选
 *   方法**（JSDoc：测试桩 / 结构子集可缺）⇒ 未实现或未知 id / 三假对象一律按「无证据」处理
 *   （不降级、不抛错；宁漏降级也不误放行）；
 * - **手牌附着 defId**（经 `attachmentCostModsOf(attDefId)?.deducts`，硬编码 commons 词表，
 *   与 card-face 表无关 ⇒ `costModsOf` 缺失时仍可判）：`hand.attached.<id>` /
 *   `hand.<cardDefId>.attached.<id>`；202 → deducts，206 → empower（同时进 deducts + 跳腿）。
 *   `hand.attached.206` 是「**某张**手牌带赋能」的弱证据（不保证就是本动作那张牌），
 *   方案明示收录，故与精确形态同判。
 *
 * **已知缺口**（方案 §2.2(c) c2 行明示；此处不发明新机制）：`*.equipped.<tag>` 形态只给 tag
 * （weapon/artifact/…），本判据按 defId 查询而 ctx 里没有现成的 tag → defId 反查 ⇒ 不实现。
 * 装备类减费源（如 3121xx 圣遗物）即便写在 when 里也**不降级**——保留旧 finding（宁漏不误判，
 * 与 ③④ 遇 anyOf 整组跳过的分工一致）；要支持需先在 card-face 表建 tag → deduct 源索引（另批）。
 */
function scanCostSourceConditions(when: readonly WhenConditionV1[] | undefined, ctx: PlanLintContext): CostSourceEvidence {
  const out: CostSourceEvidence = { deducts: false, empower: false }
  for (const c of validSimpleWhenConditions(when)) {
    if (!assertsSourcePresent(c)) continue
    const attDefId = handAttachmentDefIdOf(c.field)
    if (attDefId !== null) {
      if (attachmentCostModsOf(attDefId)?.deducts === true) out.deducts = true
      if (attDefId === HAND_ATTACH_EMPOWER) out.empower = true
      continue
    }
    const defId = costSourceDefIdOf(c.field)
    if (defId !== null && ctx.cardFace?.costModsOf?.(defId)?.deducts === true) out.deducts = true
  }
  return out
}

/**
 * under（低于卡面费）文案。`reducible = true`（when 点名了减费来源，c2）时降级为
 * informational —— 措辞取方案 §2.2(c) c2 行原文（`below card-face cost, but the rule
 * names a cost-reduction source — verify the reduction actually covers this action`），
 * 并在尾部保留卡面费文本便于定位；**不再出现 "suspected cost mistake"**（reflect/deck
 * 消费侧按该串识别严重度）。over 分支不受 c2 影响（预留骰语义仍成立）。
 */
function gateFinding(subject: string, gate: DiceGate, cmp: GateComparison, costs: NormalizedCosts, reducible = false): string {
  if (cmp.direction === "under") {
    if (reducible) {
      return `${subject}: the rule's dice gate ${gate.field} requires only ${gate.min} dice — below card-face cost, but the rule names a cost-reduction source — verify the reduction actually covers this action (card-face cost ${costs.text})`
    }
    return `${subject}: the rule's dice gate ${gate.field} requires only ${gate.min} dice, below the card cost ${costs.text} — when the dice exactly meet the gate the action is not executable (the rule's then always misses at those points); suspected cost mistake`
  }
  return `${subject}: the rule's dice gate ${gate.field} requires ${gate.min} dice, above the card cost ${costs.text} (${gate.min - cmp.need} extra) — ignore if the dice are reserved for follow-up actions, otherwise the cost may be misremembered (heuristic)`
}

function hpThresholdFinding(field: string, op: string, value: number, maxHp: number): string | null {
  const impossible = (op === ">=" && value > maxHp) || (op === ">" && value >= maxHp) || (op === "==" && value > maxHp)
  if (!impossible) return null
  return `field ${field}: condition ${op} ${value} exceeds this character's card-face HP cap ${maxHp} — unless some effect raises the HP cap, this condition is always false`
}

/**
 * useSkill 的技能持有者：数字 target 是技能伤害的**对手侧**目标（action-match.ts
 * 语义），不能当持有者用。持有者只能从 when 的 `self.active.defId ==` 条件推导；
 * 推不出（缺条件 / 非 == / 动态值）→ 返回 null，调用方跳过该校核。
 */
function skillOwnerOf(when: readonly WhenConditionV1[] | undefined): number | null {
  // F4：anyOf 组整组跳过（持有者推导只认顶层原子 defId 条件）
  for (const c of validSimpleWhenConditions(when)) {
    if (c.field !== "self.active.defId" || c.op !== "==") continue
    const v = numeric(c)
    if (v !== null) return v
  }
  return null
}

function checkActionCosts(spec: ActionSpecV1, when: readonly WhenConditionV1[] | undefined, path: string, ctx: PlanLintContext): PlanLintFinding[] {
  const out: PlanLintFinding[] = []
  // c2（2026-09-19 P3）：先取 when 的费用修正来源证据，**赋能跳腿必须先于 under/over
  // 比较**（方案 §2.4 风险 7：`changeCardCostType(Void)` 使元素闸与卡面费用**类型**的
  // 比较失去意义，先比较会批量误报）。core `applyAttachmentModifications` 的
  // `changeCardCostType` 分支保留 `diceCostSize(costs)` ⇒ 骰子**数量不变、只有颜色作废**，
  // 故 `dice.total` 闸（比数量）**不跳过**，只跳元素闸。
  const sources = scanCostSourceConditions(when, ctx)
  const gates = diceGatesOf(when).filter((g) => !(sources.empower && !g.total))
  if (gates.length === 0) return out
  const jointReservation = gates.some((g) => g.total) && gates.some((g) => !g.total && g.element !== undefined)

  if (spec.action_case === "playCard" && typeof spec.card_def_id === "number") {
    const costs = cardCostsOf(spec.card_def_id, ctx)
    if (!costs) return out
    for (const gate of gates) {
      const cmp = compareGateVariants(gate, [costs])
      if (cmp?.direction === "over" && gate.total && jointReservation) continue
      if (cmp) out.push({ kind: "card-face", path, message: gateFinding(`action card ${spec.card_def_id}`, gate, cmp, cmp.costs, sources.deducts) })
    }
    return out
  }

  if (spec.action_case === "useSkill") {
    const face = useSkillFaceOf(spec, when, ctx)
    if (face === null) return out
    const variants = costedVariantsOf(face.variants)
    if (variants.length === 0) return out
    for (const gate of gates) {
      const cmp = compareGateVariants(gate, variants)
      if (cmp?.direction === "over" && gate.total && jointReservation) continue
      if (cmp) out.push({ kind: "card-face", path, message: gateFinding(face.subject, gate, cmp, cmp.costs, sources.deducts) })
    }
  }
  return out
}

function checkHpGates(when: readonly WhenConditionV1[] | undefined, path: string, ctx: PlanLintContext): PlanLintFinding[] {
  const out: PlanLintFinding[] = []
  // F4：anyOf 组整组跳过（HP 阈值逐字段校核）
  for (const c of validSimpleWhenConditions(when)) {
    const value = numeric(c)
    if (value === null) continue
    const m = /^(?:self|opponent)\.characters\.(\d+)\.hp$/.exec(c.field)
    if (m) {
      const maxHp = maxHpOf(Number(m[1]), ctx)
      if (maxHp === undefined) continue
      const msg = hpThresholdFinding(c.field, c.op, value, maxHp)
      if (msg) out.push({ kind: "card-face", path, message: msg })
      continue
    }
    // F6（2026-09-20）：`<side>.active.hp` 阈值 × 该侧出战角色卡面 HP 上限。
    // 持有者只能从**同侧** `active.defId ==` 推导：用 self 的 defId 解释
    // opponent.active.hp 是误判（两侧出战角色不同）；推不出（缺条件 / 非 == / 动态值）
    // 即跳过——宁漏不误判。
    const ma = /^(self|opponent)\.active\.hp$/.exec(c.field)
    if (!ma) continue
    const owner = activeOwnerOf(when, ma[1] as "self" | "opponent")
    if (owner === null) continue
    const maxHp = maxHpOf(owner, ctx)
    if (maxHp === undefined) continue
    const msg = hpThresholdFinding(c.field, c.op, value, maxHp)
    if (msg) out.push({ kind: "card-face", path, message: msg })
  }
  return out
}

/**
 * 某侧**出战角色**的 defId：从 when 的 `<side>.active.defId == <number>` 推导。
 * 推不出（缺条件 / 非 == / 非数字值）→ null，调用方跳过该校核（宁漏不误判）。
 * `skillOwnerOf`（useSkill 技能持有者）是 self 侧的同形态推导，本函数是其泛化。
 */
function activeOwnerOf(when: readonly WhenConditionV1[] | undefined, side: "self" | "opponent"): number | null {
  // F4：anyOf 组整组跳过（持有者推导只认顶层原子 defId 条件）
  for (const c of validSimpleWhenConditions(when)) {
    if (c.field !== `${side}.active.defId` || c.op !== "==") continue
    const v = numeric(c)
    if (v !== null) return v
  }
  return null
}

/**
 * ④d damage_min × 卡面字面伤害（useSkill 技能基础伤害 / **F5**：playCard 卡面字面伤害）。
 *
 * **多段求和口径（P1-5，2026-09-19）**：真值不再是 `damage[0]`（单段），而是
 * **Σ 同一次技能/卡结算内的全部字面量伤害段**（`CardFaceTable.baseDamageSumOf`；
 * `.endPhaseDamage(...)` 段不计——结束阶段伤害不属于本次行动的斩杀口径，见
 * card-face-table 头注）。阈值 = Σ段 + 2（反应/增益余量）。旧口径把提纳里 17023
 * （`.damage(Piercing,1)` + `.damage(Dendro,4)`）的正确总伤判成超标，方向相反的
 * 激励（写得越准越容易被打回）。
 *
 * **dynamic 不再静默放行（P1-5）**：此前「存在 dynamic / 无字面量变体」⇒ 整腿跳过，
 * 早柚 15072（字面量在闭包内）这类技能任何 damage_min 都无人核查。现在：
 * - 任一变体的 Σ段 + 2 ≥ damage_min ⇒ **不报**（正确的多段/含余量值绝不误报）；
 * - 否则若存在 dynamic 变体（或该变体无字面量真值）⇒ 落**一条信息级 finding**
 *   （文案注明 `informational`，不当作数值错误——静态不可验证，不代表断言错）；
 * - 全部变体都有字面量真值 ⇒ 照旧报超标（文案说明 base damage = Σ 段）。
 *
 * playCard（F5，2026-09-20）：`damage_min` 比的是 preview 对**对手**的伤害
 * （action-match.ts 的 `previewDamageVsOpponent`），真值同样只取 card-face-table 的
 * **卡面字面伤害**——卡面**确无**字面伤害条目（非 dynamic）⇒ 基准 0（该牌不造成字面
 * 伤害，preview 恒 0；审计最小复现：治疗支援 321006 + damage_min 5 此前零 finding）；
 * dynamic 卡同技能侧改落信息级 finding。
 */

/** 该变体的字面量伤害下界（Σ 段，不含 endPhase）；优先 Σ 面，旧表桩回落单段 `baseDamageOf` */
function literalDamageSumOf(def: CardFaceDef, ctx: PlanLintContext): number | undefined {
  return ctx.cardFace?.baseDamageSumOf?.(def.defId) ?? ctx.cardFace?.baseDamageOf(def.defId)?.value
}

/** Σ 口径的说明片段（P1-5；挂在超标文案里，不改变既有措辞前缀） */
const SUM_SCOPE_NOTE = "base damage here = the sum of every literal damage segment of one skill use, and reactions/bonuses settle per damage instance"

function checkDamageMin(spec: ActionSpecV1, when: readonly WhenConditionV1[] | undefined, path: string, ctx: PlanLintContext): PlanLintFinding[] {
  const damageMin = spec.damage_min
  if (typeof damageMin !== "number") return []
  const tail = "heuristic hint, please double-check the damage number (ignore if it depends on a specific reaction/equipment bonus)"

  // F5：playCard 分支（此前整类跳过 ⇒ 卡面数值校核在 playCard + damage_min 上全盲）
  if (spec.action_case === "playCard") {
    if (typeof spec.card_def_id !== "number") return []
    const def = ctx.cardFace?.get(spec.card_def_id)
    // 未知卡（存在性归 validate）→ 跳过
    if (!def) return []
    const subject = `action card ${spec.card_def_id}`
    const segments = def.damage.filter((d) => d.endPhase !== true).map((d) => d.value)
    const sum = segments.length > 0 ? segments.reduce((s, v) => s + v, 0) : undefined
    // 字面量 Σ + 2 余量满足即不报（多段求和口径）
    if (sum !== undefined && damageMin <= sum + 2) return []
    if (def.dynamic) {
      return [{
        kind: "card-face",
        path,
        message: `${subject}: then.damage_min=${damageMin} cannot be verified statically (informational, not necessarily wrong) — this card has a non-literal damage component (dynamic: a runtime-variable damage call or a damage modifier)${sum !== undefined ? `, and its literal segments total ${sum} (+2 allowance = ${sum + 2})` : ""}; ${SUM_SCOPE_NOTE}`,
      }]
    }
    if (sum === undefined) {
      return [{
        kind: "card-face",
        path,
        message: `${subject}: then.damage_min=${damageMin} exceeds the card's card-face damage 0 + 2 (reaction/buff allowance) — this card has no literal damage entry, so preview damage against the opponent stays 0 and no candidate can pass this filter; ${tail}`,
      }]
    }
    return [{
      kind: "card-face",
      path,
      message: `${subject}: then.damage_min=${damageMin} exceeds the card's base damage ${sum} + 2 (reaction/buff allowance; ${SUM_SCOPE_NOTE}) — ${tail}`,
    }]
  }

  if (spec.action_case !== "useSkill") return []
  const face = useSkillFaceOf(spec, when, ctx)
  if (face === null) return []
  const variants = face.variants
  if (variants.length === 0) return []
  const subject = face.subject
  const literal = variants
    .map((def) => ({ def, sum: literalDamageSumOf(def, ctx) }))
    .filter((x): x is { def: CardFaceDef; sum: number } => x.sum !== undefined)
  // 任一字面量变体满足即不报（多段求和口径）
  if (literal.some((x) => damageMin <= x.sum + 2)) return []
  // dynamic / 无字面量真值的变体 ⇒ 不再静默放行：落一条信息级 finding（静态不可验证，
  // 不当作数值错误——「不误报正确值」由上面的 return 保证）
  const unverifiable = variants.find((def) => def.dynamic || literalDamageSumOf(def, ctx) === undefined)
  if (unverifiable !== undefined) {
    const lowerBound = literalDamageSumOf(unverifiable, ctx)
    return [{
      kind: "card-face",
      path,
      message: `${subject}: then.damage_min=${damageMin} cannot be verified statically (informational, not necessarily wrong) — skill ${unverifiable.defId} has a non-literal damage component (dynamic: a runtime-variable damage call or a damage modifier)${lowerBound !== undefined ? `, and its literal segments total ${lowerBound} (+2 allowance = ${lowerBound + 2})` : ", and it has no literal damage segment at all"}; keep the number only if you can justify the extra damage instances/bonuses; ${SUM_SCOPE_NOTE}`,
    }]
  }
  if (literal.length === 1) {
    return [{
      kind: "card-face",
      path,
      message: `${subject}: then.damage_min=${damageMin} exceeds the skill's base damage ${literal[0].sum} + 2 (reaction/buff allowance; ${SUM_SCOPE_NOTE}) — ${tail}`,
    }]
  }
  const listed = literal.map((x) => `${x.sum} (skill ${x.def.defId})`).join(" / ")
  return [{
    kind: "card-face",
    path,
    message: `${subject}: then.damage_min=${damageMin} exceeds every literal variant's base damage + 2 (card-face bases: ${listed}) — ${tail}`,
  }]
}

/**
 * then.skill_def_id 存在性校核：必须属于己方任一角色的技能（存在性归 lint——
 * validate 不做技能归属检查）。ctx.deck 缺省时跳过（不误报）。
 *
 * C-N4（2026-09-20 静态工具审计修复）：**卡面事实表缺失或为空时整体跳过**。
 * `buildCardFaceTable` 在 @gi-tcg/data 源码不可读时返回 `emptyTable`（size 0，
 * `card-face-table.ts` 的 `dataSrcDirOf()` 返回 null 分支），此时 `skillsOf` 恒 []
 * ⇒ `known` 恒空 ⇒ 本判据会把**每一条** `then.skill_def_id` 误报成「不属于本卡组、
 * 该规则永不命中」，并经 `--repair` 预算回注给模型（把环境故障读成模型的错误）。
 * 同仓锚点机检对同一降级态已有显式守卫（`cli/author-anchor-check.ts` 的
 * `table.size === 0` ⇒ unchecked 清单），此处照抄同一口径：宁漏不误判，整体跳过。
 * `ctx.cardFace === undefined`（只给 deck 不给表）同属该降级态，一并跳过。
 */
function checkSkillDefId(spec: ActionSpecV1 | undefined, path: string, ctx: PlanLintContext): PlanLintFinding[] {
  if (spec === undefined || spec === null || typeof spec !== "object") return []
  const skillDefId = spec.skill_def_id
  if (skillDefId === undefined || ctx.deck === undefined) return []
  if (ctx.cardFace === undefined || ctx.cardFace.size === 0) return []
  const known = new Set(
    ctx.deck.characters.flatMap((charDefId) => (ctx.cardFace?.skillsOf(charDefId) ?? []).map((s) => s.defId)),
  )
  if (known.has(skillDefId)) return []
  return [{
    kind: "card-face",
    path,
    message: `then.skill_def_id ${skillDefId} is not a skill of any character in your deck (deck characters: ${ctx.deck.characters.join(", ")}) — the rule can never match`,
  }]
}

function cardFaceFindings(chain: ChainRef, ctx: PlanLintContext): PlanLintFinding[] {
  const out: PlanLintFinding[] = []
  chain.rules.forEach((rule, i) => {
    const path = `${chain.path}[${i}]`
    if (rule.then === undefined || rule.then === null || typeof rule.then !== "object") {
      out.push(...checkHpGates(rule.when, path, ctx))
      return
    }
    out.push(...checkSkillDefId(rule.then, path, ctx))
    out.push(...checkActionCosts(rule.then, rule.when, path, ctx))
    out.push(...checkHpGates(rule.when, path, ctx))
    out.push(...checkDamageMin(rule.then, rule.when, path, ctx))
    if (Array.isArray(rule.thenFallbacks)) {
      rule.thenFallbacks.forEach((option, j) => {
        const then = option?.then
        if (then === undefined || then === null || typeof then !== "object") return
        const fallbackPath = `${path}.thenFallbacks[${j}]`
        out.push(...checkSkillDefId(then, fallbackPath, ctx))
        out.push(...checkActionCosts(then, rule.when, fallbackPath, ctx))
        out.push(...checkDamageMin(then, rule.when, fallbackPath, ctx))
      })
    }
  })
  return out
}

// ── ⑭ 打出时机（play-timing，2026-10-20）──────────────────────────────────

/**
 * ⑭ 的「时机感知」原子词表（**封闭集、唯一来源**；测试直接引用本常量钉正反例）。
 *
 * 语义 = 「这个条件读的是**本回合的剩余窗口 / 已走完的节拍**」，因此它的真值会随回合
 * 进程变化。判据是字段名的机械分类，不做语义推断。词表逐条对齐 `fields.ts` 的实际字段：
 *
 * - `self.declaredEnd` / `opponent.declaredEnd` —— 双方结束声明（`opponent.declaredEnd`
 *   是最强的窗口信号：对手已结束 ⇒ 本回合的剩余行动窗口全归我方）；
 * - `dice.*` —— 骰池（`dice.total` / `dice.omni` / `dice.<element>` / `dice.<element>+omni`
 *   / `dice.canReach.*`）以及对手侧的可见骰数 `opponent.dice.total`：骰子不跨回合，
 *   余骰即「还能打几张」；
 * - `hand.count` / `hand.countWithTag.<tag>` —— 手牌数（`hand.count*` 族；`hand.hasCard.<id>`
 *   不计：那是**持有**事实，与窗口无关）；
 * - `plan.turnFlag.*` —— **回合作用域**旗标（回合切换自动清零）。`plan.flag.*` 是**对局**
 *   作用域的 latch，一旦置位终身有效，不表达「本回合窗口」⇒ 不在词表内；
 * - `self.lastActionCase` / `self.cardPlayedThisTurn.*` / `self.diceSpentThisTurn` —— 本回合
 *   动作史与支出计数（`fields.ts` 的 SEQUENCE 组，回合键变化即清零）；
 * - `round` —— 回合序号（`fields.ts` 的静态字段；任务书的 `roundNumber*` 即此字段）。
 *
 * **不**收：`opp.threat.*` / `opp.estimate.*`（对手信息估计，与本节拍无关）、
 * `self.summons.*` / `self.supports.count`（盘面事实）、`hand.hasCard.*`（持有事实）。
 */
export const TIMING_AWARE_FIELD_PATTERNS: readonly RegExp[] = [
  /^(self|opponent)\.declaredEnd$/,
  /^dice\./,
  /^opponent\.dice\.total$/,
  /^hand\.count$/,
  /^hand\.countWithTag\.[a-z_]+$/,
  /^plan\.turnFlag\.[A-Za-z][A-Za-z0-9_]{0,31}$/,
  /^self\.lastActionCase$/,
  /^self\.cardPlayedThisTurn\.\d+$/,
  /^self\.diceSpentThisTurn$/,
  /^round$/,
  // 方向五：只读候选存在性谓词读的是**本次行动请求的候选面**，天然只对当前拍成立。
  /^cand\.exists\./,
]

/** 单字段是否时机感知（⑭ 判据的最小单元；导出仅供测试钉词表边界） */
export function isTimingAwareField(field: string): boolean {
  return TIMING_AWARE_FIELD_PATTERNS.some((re) => re.test(field))
}

/**
 * 规则的 when 是否**真的有**时机闸（⑭ 的判据腿 2）。
 *
 * anyOf 组的处理（与 ③ 的「整组跳过」、⑥ 的 `diluted` 子类同族口径）：
 * - 组的**全部**成员都是时机感知原子 ⇒ 该组整体构成一个时机闸（析取不改变「读的是
 *   本节拍」这一事实）；
 * - 只要有一个成员不是 ⇒ 该组**不**算时机闸——析取会让规则在非时机分支上照样命中，
 *   这正是 ⑥ `diluted` 说的「setup 实际不被要求」。
 */
function hasTimingGate(when: readonly WhenConditionV1[] | undefined): boolean {
  for (const c of when ?? []) {
    if (isAnyOfWhenCondition(c)) {
      if (c.anyOf.length > 0 && c.anyOf.every((m) => isTimingAwareField(m.field))) return true
      continue
    }
    if (isTimingAwareField(c.field)) return true
  }
  return false
}

/**
 * ⑮ 能量可行性（`energy-feasibility`，2026-11-03 P0-3）——**保守的技能侧静态核算**。
 *
 * 解决什么问题：计划能写 `round <= R` 与 `self.active.energy >= N`，但从未核算
 * "按这套牌的能量曲线，第 R 回合是否可能到 N"。两腿（互补、都只读计划与卡面事实）：
 *
 * ① **技能侧能量上限**：对每条 `then.action_case === "useSkill"` 且 when 同时含
 *    **可解析的 round 上界 R** 与**可解析的能量要求 N** 的规则，按该爆发角色的技能
 *    费用/充能收益算"到 R 回合为止的技能侧能量上限"；上限 < N ⇒ 一条 warning，
 *    文案给出算式与该规则的 path（ruleRef）。
 * ② **前置攒能动作/时序**：对每条声明"第 R 回合（或 R 回合前）开爆发"的规则
 *    （`then.skill_type === "burst"`，或 `skill_def_id` 的卡面 `skillType === "burst"`），
 *    要求计划里存在**另一条 round 有界且界 < R 的 useSkill 规则**，其角色等于爆发角色
 *    （"谁在哪个回合用什么技能攒能"）。没有 ⇒ 一条 warning。
 *
 * **边界（必须随 finding 读）**：这是**计划自身声明 + 卡面事实**的机械核算，
 * **不是可行性证明，也不是不可行性证明**：
 * - 能量上限只数牌组技能：每回合骰子预算取固定的 `ENERGY_FEASIBILITY_BASE_DICE_PER_ROUND`
 *   （8，roll 阶段基础骰），**不计**卡牌额外产骰 / 直接充能，故它是保守的"技能侧天花板"，
 *   低于要求只说明**计划没有写出达到要求的能量来源**，不说明对局里到不了；
 * - 只核算 round 上界 **>= 2** 的规则：单回合内手牌调和可换额外骰、且一回合可多次出招，
 *   固定基础骰数在 R1 上不构成上界 ⇒ 不报（宁漏不误判）；
 * - 前置动作腿只读 when 的 round 上界，不读 reason 散文、不推断实际出场顺序。
 * 文案统一以 "static arithmetic, not a feasibility proof" 收尾。
 *
 * 降级态（宁漏不误判，与 ④⑧⑭ 同族）：`ctx.cardFace` 缺省/空表 ⇒ 整类静默；
 * 角色的技能表或费用解析不出 / 存在 0 费主动技能（次数不受骰子约束）⇒ 该条跳过；
 * 能量要求或 round 上界含 `$` 以外无法解析的值 ⇒ 跳过该腿。
 */

/**
 * 每回合基础骰数（roll 阶段 8 骰）。**刻意只取基础值**：卡牌额外产骰不计入，使本核算
 * 成为"技能侧天花板"而不是可行性结论（见本类边界注）。
 */
export const ENERGY_FEASIBILITY_BASE_DICE_PER_ROUND = 8

/** ⑮ 腿 1 的解析结果：目标角色 + 到该规则上界回合必须达到的能量 */
interface EnergyRequirement {
  characterDefId: number
  requiredEnergy: number
}

/** 能量条件里 `$self.*.maxEnergy` 形态的解析（唯一支持的动态值形态；其余 `$` 一律跳过） */
function resolveEnergyValue(
  raw: unknown,
  characterDefId: number,
  face: PlanLintContext["cardFace"],
): number | null {
  if (typeof raw === "number") return raw
  if (typeof raw !== "string") return null
  if (/^\$self\.(active|characters\.\d+)\.maxEnergy$/.test(raw)) {
    return face?.get(characterDefId)?.energy ?? null
  }
  return null
}

/**
 * 从 when 提取能量要求（只认**顶层合取**原子；anyOf 组整组跳过——析取不保证该条件成立）。
 * 存在能量条件但值解析不出 ⇒ 返回 null（整腿跳过，不猜）。
 */
function energyRequirementOf(
  when: readonly WhenConditionV1[] | undefined,
  ctx: PlanLintContext,
): EnergyRequirement | null {
  const face = ctx.cardFace
  let requirement: EnergyRequirement | null = null
  for (const c of validSimpleWhenConditions(when)) {
    let characterDefId: number | null = null
    if (c.field === "self.active.energy") {
      characterDefId = activeOwnerOf(when, "self")
    } else {
      const m = /^self\.characters\.(\d+)\.energy$/.exec(c.field)
      if (m) characterDefId = Number(m[1])
    }
    if (characterDefId === null) continue
    const value = resolveEnergyValue(c.value, characterDefId, face)
    if (value === null) return null
    let required: number
    if (c.op === ">=" || c.op === "==") required = value
    else if (c.op === ">") required = value + 1
    else continue // `<=` / `<` / `!=`：不是"必须达到"的要求
    if (requirement === null || required > requirement.requiredEnergy) {
      requirement = { characterDefId, requiredEnergy: required }
    }
  }
  return requirement
}

/**
 * when 的 round 上界（规则可触发的最大回合）：取 `<= v` / `< v` / `== v` 的最小上界。
 * 无上界（只有 `>=` / `>` / 无 round 条件）⇒ null。任一 round 值解析不出 ⇒ null（整腿跳过）。
 */
function roundUpperBoundOf(when: readonly WhenConditionV1[] | undefined): number | null {
  let bound: number | null = null
  for (const c of validSimpleWhenConditions(when)) {
    if (c.field !== "round") continue
    const v = numeric(c)
    if (v === null) return null
    let upper: number
    if (c.op === "<=" || c.op === "==") upper = v
    else if (c.op === "<") upper = v - 1
    else continue
    if (bound === null || upper < bound) bound = upper
  }
  return bound
}

/** 技能的一次施放消耗的**骰子**数（费用里的 `energy` 项不是骰子） */
function skillDiceCostOf(skill: CardFaceDef): number {
  let sum = 0
  for (const cost of skill.costs) if (cost.element !== "energy") sum += cost.count
  return sum
}

/**
 * ⑮ 腿 1 的核心：角色到 `rounds` 回合为止的**技能侧能量上限** + 算式。
 *
 * - 只数主动性技能（`skillType` 非 passive 且有骰子费用）；存在 0 费主动技能 ⇒ null
 *   （次数不受骰子约束，任何上限都会被低估）；
 * - 每回合次数 = `floor(基础骰数 / 最小技能骰费)`；
 * - 每次施放充能 = 1（引擎口径：主动技能命中即 +1）+ 该角色技能上最大的字面
 *   `.gainEnergy(N)`（取最大 = 上界口径）；
 * - 结果按角色 `maxEnergy` 封顶（能量不能超上限；上限未知则不封顶）。
 */
function skillEnergyCeilingOf(
  face: NonNullable<PlanLintContext["cardFace"]>,
  characterDefId: number,
  rounds: number,
): { ceiling: number; formula: string } | null {
  const skills = face.skillsOf(characterDefId).filter((s) => s.skillType !== "passive")
  if (skills.length === 0) return null
  let minCost: number | null = null
  let maxGain = 0
  for (const skill of skills) {
    const cost = skillDiceCostOf(skill)
    if (cost === 0) return null // 0 费主动技能 ⇒ 次数不受骰子约束，不做上限
    if (minCost === null || cost < minCost) minCost = cost
    const gain = skill.grantsEnergy ?? 0
    if (gain > maxGain) maxGain = gain
  }
  if (minCost === null) return null
  const usesPerRound = Math.max(1, Math.floor(ENERGY_FEASIBILITY_BASE_DICE_PER_ROUND / minCost))
  const energyPerUse = 1 + maxGain
  const raw = rounds * usesPerRound * energyPerUse
  const maxEnergy = face.get(characterDefId)?.energy
  const capped = typeof maxEnergy === "number" ? Math.min(raw, maxEnergy) : raw
  const capNote = typeof maxEnergy === "number" && raw > maxEnergy ? ` (capped at maxEnergy ${maxEnergy})` : ""
  return {
    ceiling: capped,
    formula: `${rounds} round(s) × ${usesPerRound} skill use(s)/round × ${energyPerUse} energy/use = ${raw}${capNote}`,
  }
}

/** 规则的爆发技能读数：`skill_type === "burst"`，或 `skill_def_id` 的卡面技能类型是 burst */
function burstSkillOf(then: DecisionRuleV1["then"] | undefined, face: PlanLintContext["cardFace"]): { skillDefId: number | null } | null {
  if (then === undefined || then === null || typeof then !== "object") return null
  if (then.action_case !== "useSkill") return null
  if (then.skill_type === "burst") {
    return { skillDefId: typeof then.skill_def_id === "number" ? then.skill_def_id : null }
  }
  if (typeof then.skill_def_id === "number" && face?.get(then.skill_def_id)?.skillType === "burst") {
    return { skillDefId: then.skill_def_id }
  }
  return null
}

/** 规则里 useSkill 的施放角色：when 的 `self.active.defId` 优先；缺省从 `skill_def_id` 反查牌组 */
function ruleSkillOwnerOf(
  rule: DecisionRuleV1,
  face: PlanLintContext["cardFace"],
  deckCharacters: readonly number[] | undefined,
): number | null {
  const fromWhen = activeOwnerOf(rule.when, "self")
  if (fromWhen !== null) return fromWhen
  const skillDefId = rule.then?.skill_def_id
  if (typeof skillDefId !== "number" || face === undefined || deckCharacters === undefined) return null
  for (const characterDefId of deckCharacters) {
    if (face.skillsOf(characterDefId).some((s) => s.defId === skillDefId)) return characterDefId
  }
  return null
}

export function energyFeasibilityFindings(plan: GamePlanV1, ctx?: PlanLintContext): PlanLintFinding[] {
  if (ctx === undefined) return []
  const face = ctx.cardFace
  if (face === undefined || face.size === 0) return []
  const chains = chainsOf(plan)
  /** 全部规则 + path（爆发时序腿要跨链看有没有前置攒能规则） */
  const all = chains.flatMap((chain) => chain.rules.map((rule, i) => ({ chain, rule, path: `${chain.path}[${i}]` })))
  const out: PlanLintFinding[] = []

  // 腿 1：技能侧能量上限 < 要求
  for (const { rule, path } of all) {
    if (rule.then?.action_case !== "useSkill") continue
    const rounds = roundUpperBoundOf(rule.when)
    // 只核算 R >= 2 的规则：单回合内手牌可经调和换成额外骰子、且一回合可多次出招，
    // 固定基础骰数算出的"上限"在 R1 上不构成上界 ⇒ 宁漏不误判（见本类边界注）。
    if (rounds === null || rounds <= 1) continue
    const requirement = energyRequirementOf(rule.when, ctx)
    if (requirement === null) continue
    const ceiling = skillEnergyCeilingOf(face, requirement.characterDefId, rounds)
    if (ceiling === null || ceiling.ceiling >= requirement.requiredEnergy) continue
    out.push({
      kind: "energy-feasibility",
      path,
      message: `skill-only energy ceiling for character ${requirement.characterDefId} by round ${rounds} is ${ceiling.ceiling} (${ceiling.formula}) < the ${requirement.requiredEnergy} this rule requires. Declare the energy-gathering actions and their timing (who charges in which round, with which skill), or lower the requirement. The calculation counts deck skill costs and the base ${ENERGY_FEASIBILITY_BASE_DICE_PER_ROUND} dice per round only — it ignores card-generated dice/energy, so this is static arithmetic, not a feasibility proof. advisory lint, it never blocks the plan`,
    })
  }

  // 腿 2："第 R 回合开爆发"规则必须声明 round 有界的前置攒能 useSkill 规则
  for (const { rule, path } of all) {
    const rounds = roundUpperBoundOf(rule.when)
    if (rounds === null || rounds <= 1) continue
    const burst = burstSkillOf(rule.then, face)
    if (burst === null) continue
    const characterDefId = ruleSkillOwnerOf(rule, face, ctx?.deck?.characters)
    if (characterDefId === null) continue
    const hasPrerequisite = all.some((other) => {
      if (other.path === path) return false
      const otherRound = roundUpperBoundOf(other.rule.when)
      if (otherRound === null || otherRound >= rounds) return false
      if (other.rule.then?.action_case !== "useSkill") return false
      if (burst.skillDefId !== null && other.rule.then?.skill_def_id === burst.skillDefId) return false
      return ruleSkillOwnerOf(other.rule, face, ctx?.deck?.characters) === characterDefId
    })
    if (hasPrerequisite) continue
    const skill = burst.skillDefId === null ? "a burst-type skill" : `skill ${burst.skillDefId}`
    out.push({
      kind: "energy-feasibility",
      path,
      message: `burst-timing: this rule opens character ${characterDefId}'s burst (${skill}) by round ${rounds}, but no other rule declares a round-bounded charging action for that character before round ${rounds} (a useSkill rule with round <= ${rounds - 1}, round < ${rounds}, or round == k where k < ${rounds}). Declare who gathers the energy, in which round, and with which skill. This reads the plan's own round declarations only; it cannot prove when the energy actually arrives (static check, not a feasibility proof). advisory lint, it never blocks the plan`,
    })
  }
  return out
}

/**
 * ⑯ 角色职责（`roles`，2026-11-03 P1-4）——**声明 ↔ 规则的机械一致性检查**。
 *
 * 本类是 advisory（绝不阻断 validateGamePlan 的 ok 判定）。判据分三组，与提案的
 * "lint 三条"一一对应，另加一条"声明必须有规则兑现"的反旁路腿：
 *
 * ① **opening 归属**：`roles.opening` 声明后，`opening.chooseActive` 的**每一条**
 *    条目都必须指向该角色。静态无法求值 `when`，任意一条都可能成为首个命中；只查
 *    数组首条会让后续条件条目静默换掉首发。
 * ② **装备目标**：`roles.carry` 声明后，所有装备牌 `playCard` 规则的数字 `target`
 *    必须落在 carry 集合里；`roles.equipment` 的每条声明还必须有对应规则兑现
 *    （同一 `card_def_id` + 同一数字 `target`）。装备牌判定 = `ctx.cardKindOf` 的
 *    引擎类型 `equipment`，缺省回退卡面 tags（weapon / artifact / talent）；两者都
 *    不可知 ⇒ 不判（宁漏不误判）。
 * ③ **分回合技能链**：`roles.skillChain` 每一步必须有 `useSkill` 规则兑现（技能 id /
 *    技能类型匹配，且规则不以冲突的 `self.active.defId` 限定别人），并通过 ⑮ 的同一套
 *    P0-3 核算——第 R 回合（R ≥ 2）的技能侧能量上界 ≥ 技能能量要求，且爆发步要有更早
 *    回合的前置攒能动作（链内更早一步，或一条 round 有界的前置 useSkill 规则）。
 * ④ **反旁路**：`roles.switchTriggers` 的每条触发必须有 `switchActive` 规则兑现；
 *    否则 roles 就只是旁路描述，patch/reflect 无法从规则侧验证它。
 *
 * 降级态：无 `roles` 键 ⇒ 整类零 finding；需要卡面的腿（装备类型 / 技能能量）在
 * `ctx.cardFace` 缺省时静默降级，只保留纯结构的一致性检查（与 ④⑧⑭⑮ 同族纪律）。
 */
function isRoleRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

interface RoleRuleRef {
  rule: DecisionRuleV1
  path: string
}

/** 全部规则的定位键（global + phases + V2 意图局部规则；roles 的一致性腿跨全部链） */
function allRoleRuleRefs(plan: GamePlanV1): RoleRuleRef[] {
  const out: RoleRuleRef[] = []
  for (const chain of chainsOf(plan)) {
    chain.rules.forEach((rule, i) => out.push({ rule, path: `${chain.path}[${i}]` }))
  }
  const intents = (plan as unknown as { intents?: Array<{ rules?: DecisionRuleV1[] }> }).intents
  ;(intents ?? []).forEach((intent, k) => {
    ;(intent.rules ?? []).forEach((rule, i) => out.push({ rule, path: `intents[${k}].rules[${i}]` }))
  })
  return out
}

/** 卡是否为装备（引擎类型优先，tags 回退）；两者都不可知 ⇒ null */
function roleIsEquipmentCard(defId: number, ctx?: PlanLintContext): boolean | null {
  const kind = ctx?.cardKindOf?.(defId)
  if (kind !== undefined && kind !== null) return kind === "equipment"
  const tags = ctx?.cardFace?.get(defId)?.tags
  if (tags === undefined) return null
  return tags.some((tag) => tag === "weapon" || tag === "artifact" || tag === "talent")
}

/** 一步技能链声明的技能卡面：精确 id 优先，否则按 characterDefId + skillType 取（多variant取能量要求最高者） */
function roleSkillFaceOf(step: { characterDefId: number; skillDefId?: number; skillType?: string }, face?: CardFaceTable): CardFaceDef | null {
  if (face === undefined) return null
  if (typeof step.skillDefId === "number") return face.get(step.skillDefId) ?? null
  if (typeof step.skillType !== "string") return null
  // 计划 skill_type 是 `elemental_skill` 一类；卡面表存源码短名 `elemental` ⇒ 先映射
  const sourceType = SOURCE_SKILL_TYPE_BY_PLAN_NAME[step.skillType] ?? step.skillType
  const all = face.skillsOf(step.characterDefId).filter((s) => s.skillType === sourceType)
  const skills = all.filter((s) => s.prepared !== true)
  const pool = skills.length > 0 ? skills : all
  if (pool.length === 0) return null
  let best = pool[0]!
  for (const skill of pool) {
    if (roleEnergyCostOf(skill) > roleEnergyCostOf(best)) best = skill
  }
  return best
}

/** 技能的能量费用（costs 里 element === "energy" 的 count 之和） */
function roleEnergyCostOf(skill: CardFaceDef): number {
  let sum = 0
  for (const cost of skill.costs) if (cost.element === "energy") sum += cost.count
  return sum
}

/** when 的 round 闭区间（只认顶层合取原子；无法解析的 round 值 ⇒ null，不做范围判定） */
function roleRoundRangeOf(when: readonly WhenConditionV1[] | undefined): { lower: number; upper: number } | null {
  let lower = Number.NEGATIVE_INFINITY
  let upper = Number.POSITIVE_INFINITY
  for (const c of validSimpleWhenConditions(when)) {
    if (c.field !== "round") continue
    const v = numeric(c)
    if (v === null) return null
    if (c.op === ">=") lower = Math.max(lower, v)
    else if (c.op === ">") lower = Math.max(lower, v + 1)
    else if (c.op === "<=") upper = Math.min(upper, v)
    else if (c.op === "<") upper = Math.min(upper, v - 1)
    else if (c.op === "==") {
      lower = Math.max(lower, v)
      upper = Math.min(upper, v)
    }
  }
  return { lower, upper }
}

/** 一条规则是否兑现某步技能链声明（技能匹配 + 技能所有者可解析且等于声明角色 + round 范围覆盖该步） */
function roleSkillStepMatchesRule(
  step: { characterDefId: number; skillDefId?: number; skillType?: string; round: number },
  rule: DecisionRuleV1,
  face?: CardFaceTable,
  deckCharacters?: readonly number[],
): boolean {
  const then = rule.then
  if (then === undefined || then === null || then.action_case !== "useSkill") return false
  if (typeof step.skillDefId === "number") {
    if (then.skill_def_id !== step.skillDefId) return false
  } else if (typeof step.skillType === "string") {
    const wantType = SOURCE_SKILL_TYPE_BY_PLAN_NAME[step.skillType] ?? step.skillType
    const ruleType = typeof then.skill_type === "string"
      ? (SOURCE_SKILL_TYPE_BY_PLAN_NAME[then.skill_type] ?? then.skill_type)
      : undefined
    const typeMatches = ruleType === wantType
      || (typeof then.skill_def_id === "number" && face?.get(then.skill_def_id)?.skillType === wantType)
    if (!typeMatches) return false
  } else {
    return false
  }
  // 技能所有者必须**可解析且等于声明角色**：不能拿 B 的 burst 兑现 A 的 burst 声明。
  // 解析不出（缺卡面 / 缺牌组 / 规则只有同类型而无 active 限定）⇒ 按不匹配处理，
  // 由调用方产出一条"没有 useSkill 规则兑现"的 warning（宁报噪声，不伪造兑现）。
  const owner = ruleSkillOwnerOf(rule, face, deckCharacters)
  if (owner === null || owner !== step.characterDefId) return false
  const range = roleRoundRangeOf(rule.when)
  if (range === null) return true
  return range.lower <= step.round && step.round <= range.upper
}

/** 攒能动作允许的计划 skill_type（非 burst；带下划线的现行词表 + 旧两值形态兼容） */
const CHARGING_PLAN_SKILL_TYPES: ReadonlySet<string> = new Set([
  "normal_attack",
  "elemental_skill",
  "normal",
  "elemental",
])

/**
 * 一个**技能链步**是否可充当"更早回合的攒能动作"（P0-3 charging 判据）。
 *
 * 判据：解析得出卡面时，技能必须是**非 burst** 且**不耗能**（`energy` 费用为 0）；
 * 解析不出卡面时只信显式的非 burst 计划类型。burst 是 payoff，不是 charging；耗能
 * 技能同样不能把能量"攒"起来。
 */
function roleStepIsCharging(
  step: { characterDefId: number; skillDefId?: number; skillType?: string; round: number },
  face?: CardFaceTable,
): boolean {
  const skillFace = roleSkillFaceOf(step, face)
  if (skillFace !== null) return skillFace.skillType !== "burst" && roleEnergyCostOf(skillFace) === 0
  return step.skillType !== undefined && CHARGING_PLAN_SKILL_TYPES.has(step.skillType)
}

/** 一条已声明规则是否可充当该角色更早回合的攒能动作（同 `roleStepIsCharging` 的判据） */
function roleRuleIsCharging(
  rule: DecisionRuleV1,
  face: CardFaceTable | undefined,
  deckCharacters: readonly number[] | undefined,
  characterDefId: number,
): boolean {
  if (rule.then?.action_case !== "useSkill") return false
  if (ruleSkillOwnerOf(rule, face, deckCharacters) !== characterDefId) return false
  if (typeof rule.then.skill_def_id === "number") {
    const skillFace = face?.get(rule.then.skill_def_id)
    if (skillFace === undefined) return false
    return skillFace.skillType !== "burst" && roleEnergyCostOf(skillFace) === 0
  }
  if (typeof rule.then.skill_type === "string") {
    return CHARGING_PLAN_SKILL_TYPES.has(rule.then.skill_type)
  }
  return false
}

export function rolesFindings(plan: GamePlanV1, ctx?: PlanLintContext): PlanLintFinding[] {
  const roles = plan.roles
  if (!isRoleRecord(roles)) return []
  const out: PlanLintFinding[] = []
  const allRules = allRoleRuleRefs(plan)
  const deckCharacters = ctx?.deck?.characters

  // ① opening 归属：声明的开局位必须覆盖全部 chooseActive 条目
  const declaredOpening = roles.opening
  if (typeof declaredOpening === "number" && Number.isFinite(declaredOpening)) {
    const chooseActive = Array.isArray(plan.opening?.chooseActive) ? plan.opening.chooseActive : []
    if (chooseActive.length === 0) {
      out.push({
        kind: "roles",
        path: "roles.opening",
        message: `roles.opening declares character ${declaredOpening} as the opening slot, but opening.chooseActive has no entry — the declared opening slot is not realised by any rule (add a chooseActive rule or drop the declaration). advisory lint, it never blocks the plan`,
      })
    } else {
      chooseActive.forEach((entry, i) => {
        if (!isRoleRecord(entry)) return
        if (entry.characterDefId === declaredOpening) return
        out.push({
          kind: "roles",
          path: `opening.chooseActive[${i}].characterDefId`,
          message: `chooseActive starts character ${String(entry.characterDefId)}, but roles.opening declares ${declaredOpening} — every chooseActive rule can be the first match (its when cannot be evaluated statically), so the first active must land on the declared opening slot. Change this entry to ${declaredOpening}, or declare the alternative opening in roles.opening. advisory lint, it never blocks the plan`,
        })
      })
    }
  }

  // ② 装备目标：carry 声明后，装备规则的数字 target 必须落在 carry 内；声明必须有规则兑现
  const carryRaw = roles.carry
  const carry = Array.isArray(carryRaw)
    ? carryRaw.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    : null
  const equipRaw = roles.equipment
  if (Array.isArray(equipRaw) && equipRaw.length > 0 && carry === null) {
    out.push({
      kind: "roles",
      path: "roles.equipment",
      message: "roles.equipment declares equipment targets, but roles.carry is missing — the equipment-target check is \"every declared equipment target belongs to a declared main carry\", so the declaration cannot be verified. Declare roles.carry or drop roles.equipment. advisory lint, it never blocks the plan",
    })
  }
  if (carry !== null) {
    const carrySet = new Set(carry)
    for (const { rule, path } of allRules) {
      const then = rule.then
      if (then === undefined || then === null || then.action_case !== "playCard") continue
      if (typeof then.card_def_id !== "number" || typeof then.target !== "number") continue
      if (roleIsEquipmentCard(then.card_def_id, ctx) !== true) continue
      if (carrySet.has(then.target)) continue
      out.push({
        kind: "roles",
        path: `${path}.then.target`,
        message: `equipment rule assigns card ${then.card_def_id} to character ${then.target}, but that character is not a declared carry (roles.carry = [${[...carrySet].join(", ")}]) — an equipment target must belong to a declared main carry; declare it in roles.carry or retarget the rule. advisory lint, it never blocks the plan`,
      })
    }
    if (Array.isArray(equipRaw)) {
      equipRaw.forEach((rawEntry, i) => {
        if (!isRoleRecord(rawEntry)) return
        const cardDefId = rawEntry.cardDefId
        const target = rawEntry.target
        if (typeof cardDefId !== "number" || typeof target !== "number") return
        // 声明内的「target 必须属于 carry」由 validateGamePlan 硬校验（同一矛盾不在 lint 重报）；
        // lint 只补两条**规则侧**事实：装备规则是否把牌发给非 carry、声明是否有规则兑现。
        const backed = allRules.some(({ rule }) =>
          rule.then?.action_case === "playCard"
          && rule.then?.card_def_id === cardDefId
          && rule.then?.target === target)
        if (!backed) {
          out.push({
            kind: "roles",
            path: `roles.equipment[${i}]`,
            message: `roles.equipment declares card ${cardDefId} -> character ${target}, but no playCard rule in rules/phases/intents targets that pair — roles must be realised by rules, not only described (add the rule or drop the declaration). advisory lint, it never blocks the plan`,
          })
        }
      })
    }
  }

  // ④ 反旁路：换人触发必须有 switchActive 规则兑现（不要求 when 逐字相同——规则可以更宽）
  const switchRaw = roles.switchTriggers
  if (Array.isArray(switchRaw)) {
    switchRaw.forEach((rawEntry, i) => {
      if (!isRoleRecord(rawEntry) || typeof rawEntry.to !== "number") return
      const to = rawEntry.to
      const backed = allRules.some(({ rule }) => rule.then?.action_case === "switchActive" && rule.then?.target === to)
      if (backed) return
      out.push({
        kind: "roles",
        path: `roles.switchTriggers[${i}]`,
        message: `roles.switchTriggers declares a switch to character ${to}, but no switchActive rule targets ${to} — the trigger is only described, not realised (add a switchActive rule with target ${to}, or drop the declaration). advisory lint, it never blocks the plan`,
      })
    })
  }

  // ③ 分回合技能链：规则兑现 + ⑮ 同一套 P0-3 资源/时序核算
  const chainRaw = roles.skillChain
  if (Array.isArray(chainRaw)) {
    const face = ctx?.cardFace
    chainRaw.forEach((rawEntry, i) => {
      if (!isRoleRecord(rawEntry)) return
      const round = rawEntry.round
      const characterDefId = rawEntry.characterDefId
      if (typeof round !== "number" || !Number.isInteger(round) || round <= 0) return
      if (typeof characterDefId !== "number" || !Number.isFinite(characterDefId)) return
      const step = {
        round,
        characterDefId,
        ...(typeof rawEntry.skillDefId === "number" ? { skillDefId: rawEntry.skillDefId } : {}),
        ...(typeof rawEntry.skillType === "string" ? { skillType: rawEntry.skillType } : {}),
      }
      const skillFace = roleSkillFaceOf(step, face)
      const skillLabel = step.skillDefId !== undefined ? `skill ${step.skillDefId}` : `a ${step.skillType ?? "skill"}-type skill`
      // 规则兑现：技能所有者必须**可解析且等于声明角色**；解析不出按不匹配处理并给 warning
      // （不能拿 B 的 burst 兑现 A 的 burst 声明，也不能把"没写 active 限定"读成任意角色）。
      if (!allRules.some(({ rule }) => roleSkillStepMatchesRule(step, rule, face, deckCharacters))) {
        out.push({
          kind: "roles",
          path: `roles.skillChain[${i}]`,
          message: `roles.skillChain declares character ${characterDefId} using ${skillLabel} in round ${round}, but no useSkill rule in rules/phases/intents resolves to that character's execution of that skill and can fire in that round — roles must be realised by rules, not only described (a rule whose skill owner cannot be resolved counts as not matching). advisory lint, it never blocks the plan`,
        })
      }
      // 能量腿：与 ⑮ 腿 1 同源（skillEnergyCeilingOf / ENERGY_FEASIBILITY_BASE_DICE_PER_ROUND）。
      // R1 不核算（单回合调和/多次出招使基础骰不构成上界，见 ⑮ 边界注）。
      if (skillFace !== null && face !== undefined && round >= 2) {
        const requiredEnergy = roleEnergyCostOf(skillFace)
        if (requiredEnergy > 0) {
          const ceiling = skillEnergyCeilingOf(face, characterDefId, round)
          if (ceiling !== null && ceiling.ceiling < requiredEnergy) {
            out.push({
              kind: "roles",
              path: `roles.skillChain[${i}]`,
              message: `roles.skillChain step ${i} fails the P0-3 energy check: skill-only energy ceiling for character ${characterDefId} by round ${round} is ${ceiling.ceiling} (${ceiling.formula}) < the ${requiredEnergy} energy that skill costs. Declare the energy-gathering actions and their timing, or move the step later. The calculation counts deck skill costs and the base ${ENERGY_FEASIBILITY_BASE_DICE_PER_ROUND} dice per round only — static arithmetic, not a feasibility proof. advisory lint, it never blocks the plan`,
            })
          }
        }
      }
      // 时序腿：爆发步必须有更早回合的**攒能动作**（不是任意更早 useSkill）。
      // 判据 = P0-3 charging：非 burst 且不耗能；同一 burst 不能给自己当垫步。
      const isBurst = step.skillType === "burst" || skillFace?.skillType === "burst"
      if (isBurst && round >= 2) {
        const chainHasEarlier = chainRaw.some((other, j) => {
          if (j === i || !isRoleRecord(other)) return false
          if (other.characterDefId !== characterDefId) return false
          if (typeof other.round !== "number" || other.round >= round) return false
          const otherStep = {
            round: other.round,
            characterDefId,
            ...(typeof other.skillDefId === "number" ? { skillDefId: other.skillDefId } : {}),
            ...(typeof other.skillType === "string" ? { skillType: other.skillType } : {}),
          }
          return roleStepIsCharging(otherStep, face)
        })
        const ruleHasEarlier = allRules.some(({ rule }) => {
          const upper = roundUpperBoundOf(rule.when)
          if (upper === null || upper >= round) return false
          return roleRuleIsCharging(rule, face, deckCharacters, characterDefId)
        })
        if (!chainHasEarlier && !ruleHasEarlier) {
          out.push({
            kind: "roles",
            path: `roles.skillChain[${i}]`,
            message: `roles.skillChain step ${i} fails the P0-3 timing check: it opens character ${characterDefId}'s burst in round ${round}, but neither an earlier chain step for that character (round < ${round}) nor a round-bounded charging useSkill rule (round <= ${round - 1}) is declared. Declare who gathers the energy, in which round, and with which skill. This reads the plan's own round declarations only; it cannot prove when the energy actually arrives (static check, not a feasibility proof). advisory lint, it never blocks the plan`,
          })
        }
      }
    })
  }

  return out
}

/**
 * ⑭ 打出时机的转译（2026-10-20；判据见文件头 ⑭、词表见 `TIMING_AWARE_FIELD_PATTERNS`）。
 *
 * 三条腿全命中才报一条 finding：
 * ① `then.action_case === "playCard"` 且 `then.card_def_id` 为数字（可机械定位到一张牌）；
 * ② 该牌的**引擎类型 = `eventCard`**（= 非持续物）。持续物（`support` / `equipment`）
 *    **一律不报**——回合末把余骰打成支援/装备是合法打法（提案 §1 的合法反例列），
 *    这是本类最重要的假阳面；
 * ③ 该规则的 `when` 里没有任何时机感知原子（`hasTimingGate === false`）。
 *
 * 降级态：`ctx.cardFace` 缺省或空表、或 `ctx.cardKindOf` 未注入 ⇒ 整类静默（宁漏不误判；
 * 环境故障不得读成模型的错误，与 ④⑧ 的同族守卫口径一致）。
 */
function playTimingFindings(plan: GamePlanV1, ctx?: PlanLintContext): PlanLintFinding[] {
  const face = ctx?.cardFace
  const cardKindOf = ctx?.cardKindOf
  if (face === undefined || face.size === 0 || cardKindOf === undefined) return []
  const out: PlanLintFinding[] = []
  for (const chain of chainsOf(plan)) {
    chain.rules.forEach((rule, i) => {
      if (rule.then?.action_case !== "playCard") return
      const defId = rule.then.card_def_id
      if (typeof defId !== "number") return
      if (cardKindOf(defId) !== "eventCard") return
      if (hasTimingGate(rule.when)) return
      const name = face.nameOf?.(defId)
      out.push({
        kind: "play-timing",
        path: `${chain.path}[${i}]`,
        message: `event card rule without timing gate — card ${defId}${name !== undefined ? ` ${name}` : ""} is an event card (it resolves once and leaves no persistent support/equipment behind), yet this rule's when never reads whether its window is still open this round, so it fires identically on the first action of the round and on the last (where the payout is already unreachable). Add one timing-aware atom to when, e.g. {"field": "opponent.declaredEnd", "op": "==", "value": true} (the opponent already ended, so the remaining window is ours) or a dice.<element>+omni / hand.count gate that only holds while the window is real; if the card is only worth a round-end dump, keep that dump on a persistent card (support/equipment) and say so in reason. advisory lint, it never blocks the plan`,
      })
    })
  }
  return out
}

function hasExecutableThreatGate(atoms: readonly SimpleWhenConditionV1[]): boolean {
  return atoms.some(
    (a) =>
      a.field === "opp.threat.burstReady" ||
      a.field === "opp.threat.burstP" ||
      a.field === "opp.threat.maxDamage" ||
      a.field === "opp.threat.maxDamageAfterSwitch" ||
      a.field.startsWith("opp.threat.maxDamageWithinActions.") ||
      (a.field === "opp.threat.lethal" && a.op === "==" && a.value === true),
  )
}

/** 明确的路线旗标 + 当前角色不是交棒目标：这是计划好的交棒，而非无条件切残血。 */
function isExplicitHandoff(atoms: readonly SimpleWhenConditionV1[], targetId: number): boolean {
  const routeFlag = atoms.some((a) => /^plan\.(flag|turnFlag)\./.test(a.field) && a.op === "==" && (a.value === true || a.value === "true"))
  const notCurrent = atoms.some((a) => a.field === "self.active.defId" && a.op === "!=" && numeric(a) === targetId)
  return routeFlag && notCurrent
}

function hasDiceTotalRange(atoms: readonly SimpleWhenConditionV1[], minimum: number, maximum: number): boolean {
  let lo = Number.NEGATIVE_INFINITY
  let hi = Number.POSITIVE_INFINITY
  let hasLo = false
  let hasHi = false
  for (const a of atoms) {
    if (a.field !== "dice.total") continue
    const value = numeric(a)
    if (value === null) continue
    if (a.op === "==" || a.op === ">=" || a.op === ">") {
      lo = Math.max(lo, a.op === ">" ? value + 1 : value)
      hasLo = true
    }
    if (a.op === "==" || a.op === "<=" || a.op === "<") {
      hi = Math.min(hi, a.op === "<" ? value - 1 : value)
      hasHi = true
    }
  }
  return hasLo && hasHi && lo >= minimum && hi <= maximum && lo <= hi
}

/** 对手已结束，且条件把剩余骰明确限定在 1–2：允许主动切人调整下轮先手站位。 */
function isPostEndResidualSwitch(atoms: readonly SimpleWhenConditionV1[]): boolean {
  const opponentEnded = atoms.some((a) => a.field === "opponent.declaredEnd" && a.op === "==" && (a.value === true || a.value === "true"))
  return opponentEnded && hasDiceTotalRange(atoms, 1, 2)
}

/** 对手尚未结束时明确保留 3–5 骰并主动 declareEnd，是合法的下一轮先手规划。 */
function isProactiveEarlyEnd(rule: DecisionRuleV1): boolean {
  if (rule.then?.action_case !== "declareEnd") return false
  const atoms = validSimpleWhenConditions(rule.when)
  const opponentPlaying = atoms.some((a) => a.field === "opponent.declaredEnd" && a.op === "==" && (a.value === false || a.value === "false"))
  return opponentPlaying && hasDiceTotalRange(atoms, 3, 5)
}

function reachabilityFindings(plan: GamePlanV1, ctx?: PlanLintContext): PlanLintFinding[] {
  const out: PlanLintFinding[] = []
  const isKnownDeck = plan.context?.opponent?.kind === "known_deck"
  const checkWhenGate = (when: readonly WhenConditionV1[] | undefined, path: string, allowInsertBeforeHint: boolean, insertBeforeSet: boolean): void => {
    const conjunctCount = when?.length ?? 0
    if (conjunctCount >= 7) {
      const anchorHint = isKnownDeck && allowInsertBeforeHint && !insertBeforeSet
        ? ` In a Single-layer plan, consider declaring "insertBefore": "global:<priority>" instead of stacking defensive guard conjuncts.`
        : ""
      out.push({
        kind: "reachability",
        path,
        message: `over-constrained when (${conjunctCount} conjuncts >= 7) multiplies joint reachability toward zero — trim redundant or non-discriminating conjuncts to keep the rule reachable.${anchorHint} advisory lint, it never blocks the plan`,
      })
    }
    for (const c of validSimpleWhenConditions(when)) {
      if (c.field.endsWith(".hp") && c.op === "==" && typeof c.value === "number" && c.value > 1 && c.value < 10) {
        out.push({
          kind: "reachability",
          path: `${path}.when`.replace(/\.when\.when$/, ".when").replace(/\.entry_when\.when$/, ".entry_when"),
          message: `brittle point-equality HP gate (${c.field} == ${c.value}) only matches a single exact HP value and is frequently skipped — use a range (<= or >=) instead unless exact HP is strictly required. advisory lint, it never blocks the plan`,
        })
      }
    }
  }
  const checkRule = (rule: DecisionRuleV1, path: string, allowInsertBeforeHint: boolean): void => {
    checkWhenGate(rule.when, path, allowInsertBeforeHint, rule.insertBefore !== undefined)
    const atoms = allWhenAtoms(rule.when)
    if (
      rule.then?.action_case === "playCard" &&
      isDefensiveThen(rule.then, ctx?.cardFace) &&
      atoms.some((a) => a.field === "opponent.active.energy") &&
      !hasExecutableThreatGate(atoms)
    ) {
      out.push({
        kind: "reachability",
        path: `${path}.when`,
        message: `unchecked enemy-burst defensive gate: checking opponent.active.energy alone does not verify matching/omni dice executability (and fires against any full-energy opponent unless opponent.active.defId is pinned) — prefer opp.threat.burstReady == true (or opp.threat.maxDamage*) and pin opponent.active.defId when guarding a specific burst. advisory lint, it never blocks the plan`,
      })
    }
    if (rule.then?.action_case === "switchActive" && typeof rule.then.target === "number") {
      const targetId = rule.then.target
      const topLevelAtoms = validSimpleWhenConditions(rule.when)
      const hasAliveGate = atoms.some((a) => a.field === `self.characters.${targetId}.alive`)
      const hasHpGate = atoms.some((a) => a.field === `self.characters.${targetId}.hp`)
      const isLethalDefense = atoms.some((a) => a.field === "opp.threat.lethal" && a.op === "==" && a.value === true)
      const intentionalHandoff = isExplicitHandoff(topLevelAtoms, targetId) || isPostEndResidualSwitch(topLevelAtoms)
      if (hasAliveGate && !hasHpGate && !isLethalDefense && !intentionalHandoff) {
        const f: PlanLintFinding = {
          kind: "reachability",
          path: `${path}.when`,
          message: `proactive switchActive to ${targetId} checks self.characters.${targetId}.alive without an HP floor (self.characters.${targetId}.hp >= N) — this can rotate in a near-dead character to be one-shot on the next turn; prefer gating on self.characters.${targetId}.hp >= N, or declare the explicit handoff / post-end residual-dice positioning conditions`,
        }
        out.push(f)
      }
    }
  }
  for (const chain of chainsOf(plan)) {
    chain.rules.forEach((rule, i) => checkRule(rule, `${chain.path}[${i}]`, true))
  }
  const intents = (plan as unknown as { intents?: Array<{ entry_when?: WhenConditionV1[]; rules?: DecisionRuleV1[] }> }).intents
  ;(intents ?? []).forEach((intent, k) => {
    if (Array.isArray(intent.entry_when)) {
      checkWhenGate(intent.entry_when, `intents[${k}].entry_when`, false, true)
    }
    ;(intent.rules ?? []).forEach((rule, i) => checkRule(rule, `intents[${k}].rules[${i}]`, false))
  })
  return out
}
