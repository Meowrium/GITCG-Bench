# Agent Note: 费用修正（减费/增费/无效化）传递链路扩展调查与实现方案

Status: archived —— 封印（原 implemented，按复核 G3 降级，正文冻结）；已落地；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> **状态：提案** · 2026-09-19 · 前置：「费用减少传递链路」审查报告（同日前一轮） · 范围：`packages/gi-agent/src/runtime/plan-oneshot/` harness × `packages/core` 引擎 × `packages/data` 数据 · 本文只做只读调查与方案设计，不含代码改动。

---

## 0. 结论速览

| 层 | 引擎实现 | RPC 可见性 | harness 现状 |
|---|---|---|---|
| L0 静态卡面费 | `costOfCard(definition)` | `EntityState.definition_cost`（state.proto:103） | ✅ 已用（author 牌表 / lint 真值表 / 锚点断言） |
| L1 手牌附着修正（增费/减费/改费型/禁调和） | `applyAttachmentModifications`（core/src/utils.ts:847-926） | 己方手牌 `EntityState.attachment[]`（state.proto:105）+ 候选 `Action.required_cost` | ⚠️ 数据**已在 stateSignature 里**，但 digest/fields/trace 零消费 |
| L2 行动级 deduct（modifyAction0..4） | `ActionPreviewer.modifyAndPreview`（core/src/preview.ts:272-279） | 候选 `Action.required_cost` / `validity` | ✅ 匹配链正确（走引擎候选）；❌ LLM 可见面为零、骰子闸按静态费书写 |
| L3 无效化 | 附着 208 / `eventEffectless` tag → `willBeEffectless`（core/src/game.ts:838-845, 1050） | 候选 `PlayCardAction.will_be_effectless`（proto/action.proto:35；io.ts:680） | ❌ **完全未消费**：候选保持 VALID，规则匹配/fallback/thenMiss 分类都会当它正常牌 |

**三个新确认的实质缺陷**（在上一轮五点结论之上）：

1. **无效化候选会被当成正常牌选中**：`candidateMatchesSpec`（action-match.ts:152-204）不过滤 `willBeEffectless`；fallback 的 `costOf` 排序（plan-player-io.ts:1084-1086）甚至会把"最便宜的无效牌"选中。打出无效牌 = 白扔一动 + 白扔一牌。
2. **提示词有一条事实性错误**：rule-economy.md:28 宣称 "an unplayable card produces no candidate anyway" —— 对无效化牌**不成立**（候选照出、VALID 照标）。
3. **己方手牌附着其实早就在 stateSignature 里**（`handCard[].attachment`，io.ts:536-538 → exposeAttachment :542-564），只是 fields 白名单没有对应字段、digest 不渲染 —— 修"看不到"不需要动引擎/proto，是纯 harness 侧工作。

---

## 1. 第一步：补充调查（只读，全部带 文件:行号）

### A. 引擎附着机制全集

#### A.1 AttachmentModification 六种修正（不止三种）

`packages/core/src/base/attachment.ts:9-37` 判别联合：

| type | 含义 | builder DSL（builder/attachment.ts） |
|---|---|---|
| `increaseCardCost{value}` | 费用 +N | `.addCost(v)`（:31-47，支持 `(state,self)=>number` 动态值） |
| `decreaseCardCost{value}` | 费用 −N | `.deductCost(v)`（:48-64） |
| `changeCardCostType{toType}` | 费用类型整体改写（保留能量费） | `.changeCostType(t)`（:65-71） |
| `changeCardTuningTarget{tuningTarget}` | 调和产出骰类型改写 | `.changeTuningTarget(t)`（:72-77） |
| `disableCardTuning` | 禁止调和 | `.disableTuning()`（:85-89） |
| `makeEffectless` | 打出无效 | `.makeEffectless()`（:79-83） |

六分支全部在 `applyAttachmentModifications` 处理（`packages/core/src/utils.ts:879-910`）：increase :881-884（`appendCost` 按优先级表 :868-878 追加）/ decrease :885-888 / changeCardCostType :889-892（:911-918 整体重设费用 Map、保留 Energy）/ changeCardTuningTarget :893-896 / disableCardTuning :897-900 / makeEffectless :901-904。返回 `ModifiedHandCardInformation{requiredCost, shouldFast, disableTuning, willBeEffectless, tunedToType}`（:919-925，接口 :800-806 附近）。

#### A.2 「无效化」在引擎里如何实现 —— **不是 validity，是 `will_be_effectless`**

- **候选照常生成且 validity=VALID**：`game.ts:1027-1051` 对每张手牌调 `applyAttachmentModifications`，`willBeEffectless` 进 `actionInfoBase`（:1050）；目标过滤后照推 `validity: VALID`（:1080-1086）。
- **RPC 暴露**：`PlayCardAction.will_be_effectless = 4`（proto/action.proto:35）；`exposeAction` 透传（io.ts:680）。
- **执行时丢弃**：`game.ts:838-845` —— `willBeEffectless` 为真则 `removeEntity(reason: "eventCardPlayNoEffect")`，不执行技能；`onPlayCard` 事件仍发（:851-854）。
- **预览同步跳过**：preview.ts:317。
- **ActionValidity 全枚举**（proto/rpc.proto:34-41）：`VALID=0 / CONDITION_NOT_MET=1 / NO_TARGET=2 / NO_DICE=3 / NO_ENERGY=4 / DISABLED=5`。`DISABLED` 只用于两处：出战角色技能被禁用（game.ts:987-994，`isSkillDisabled`）与元素调和被禁（game.ts:1102-1104，`disableTuning`）。**没有"不可打出"枚举值**——「不可打出」在本引擎不存在为候选级状态，只有「可打出但无效」。
- **第二个无效化来源（无附着）**：`utils.ts:858-862` —— 玩家 combatStatus 带 `eventEffectless` tag 时**所有事件牌** `willBeEffectless=true`（数据侧：301018 严禁通行？StrictProhibited，place.ts:350-355，`.tags("eventEffectless")`）。

#### A.3 手牌实体能挂 attachment；位置与生命周期

- state 树：`EntityState.attachments: AttachmentState[]`（base/state.ts:193-199）；`AttachmentState{id, definition, variables}`（:203-208）。手牌、牌库牌都是 `EntityState`，**牌库里的牌同样可以带附着**（月矩力试验设计局给牌库牌赋能，place.ts:912-919，抓上手后附着仍在）。
- 挂接 API：`c.attach(def, target)`（builder/context/skill.ts:1179）、`attachCostIncrease(target, value=1)`（:1245）、`attachCostReduction(target, value=1)`（:1257）；技能上下文方法名清单 :2231-2232。
- 生命周期：附着跟随宿主实体；宿主离开（打出/调和/舍弃/被偷）即随实体移除。无独立 duration 机制（attachment builder 禁 `.usage()`，builder/attachment.ts:125-127）。
- 通用附着定义（数据侧单一来源 `packages/data/src/commons.ts`）：

| defId | 名称 | 效果 | 定义位置 |
|---|---|---|---|
| 201 | 费用增加 | +1/层，可叠加 | commons.ts:181-184 |
| 202 | 费用降低 | −1/层，可叠加 | commons.ts:192-195 |
| 204 | 电击 | tag + 结束阶段穿透伤害（在手牌中时） | commons.ts:213-223 |
| 206 | 赋能 | 费用改 Void（任意骰）+ 调和出万能 | commons.ts:256-259 |
| 207 | 不可调和 | disableTuning | commons.ts:267-269 |
| 208 | 无效化 | makeEffectless | commons.ts:277-279 |

### B. 数据侧真实用例

#### B.1 手牌附着·费用增加（201）

| 来源 | defId | 效果一句话 | 位置 |
|---|---|---|---|
| 超导祝佑·极寒 | 303041 | 敌方受物理/冰伤后：敌方随机 1 手牌 +费用增加+不可调和（2/回合） | cards/support/blessing.ts:26-45 |
| 汐印石 | 321036 | 行动阶段开始：敌方随机 1 手牌 +费用增加+不可调和（可用 2 次） | cards/support/place.ts:834-844 |
| 菈乌玛 E（17112） | — | 若我方手牌有费用降低，移除 1 层（实现 = 加 1 层费用增加抵消）换强化召唤物 | characters/dendro/lauma.ts:71-90 |
| 伊涅芙天赋 循环整流引擎 | 214171 | 我方触发月感电后：敌方随机 1 手牌费用增加 | characters/electro/ineffa.ts:141-148 |

#### B.2 手牌附着·费用降低（202）

| 来源 | defId | 效果一句话 | 位置 |
|---|---|---|---|
| **月绽放反应（引擎内置）** | — | 触发方随机 1 手牌费用降低 | core/src/builder/reaction.ts:165-175 |
| 霜月之坊 | 321037 | 结束阶段：我方随机 2 手牌费用降低（2 次） | cards/support/place.ts:854-869 |
| 另一侧的霜月（秘传） | 330013 | 打出及每行动阶段开始：我方随机 1 手牌费用降低 | cards/event/legend.ts:397-424 |
| 月兆·满辉 | 331721 | 我方随机 1 手牌 + 牌库顶牌费用降低 | cards/event/other.ts:314-329 |
| 菈乌玛 Q（17113） | — | 我方随机 3 张非零费手牌费用降低 | characters/dendro/lauma.ts:98-110 |
| 菈乌玛被动（17114） | — | 敌方受月绽放时：我方牌库随机 1 牌费用降低 | characters/dendro/lauma.ts:119-129 |

#### B.3 手牌附着·无效化（208）与 tag 无效化

| 来源 | defId | 效果一句话 | 位置 |
|---|---|---|---|
| 梅洛彼得堡 | 321018 | 禁令积满 6：敌方随机 1 手牌无效化（不重复赋予已有者） | cards/support/place.ts:363-382 |
| 裁定之时（秘传） | 330006 | 敌方打出事件牌后：敌方**手牌中全部事件牌**无效化 | cards/event/legend.ts:140-169 |
| （tag 机制）严禁通行 | 301018 | combatStatus 带 `eventEffectless`：本阵营事件牌打出无效（无附着，引擎特判） | cards/support/place.ts:350-355 + core/utils.ts:858-862 |

#### B.4 其他附着形态（改费型/禁调和/电击）

- **赋能 206**（费用变任意骰）：那夏镇 321038（place.ts:879-896，≥2 费手牌）/ 月矩力试验设计局 321039（place.ts:906-924，牌库牌）/ 天才的改造法 332060（other.ts:2422-2434）/ 叮铃哐啷军团 332061（other.ts:2443-2462）/ 爱诺天赋 212161（aino.ts:119-142）。银月之庭 321035 反向消费（计数 CostReduction/Empowerment 入场，place.ts:816-825）。
- **不可调和 207**：见 B.1（303041/321036）+ 伊涅芙被动 14174（ineffa.ts:82-92，电击牌追加禁调和）。另有卡面级 `.disableTuning()`（非附着）：禁忌知识 301020（other.ts:1260-1264）。
- **电击 204**：雷暴云 205（commons.ts:233-247）、伊涅芙天赋 214171（ineffa.ts:128-139）。

#### B.5 行动级 deduct 代表卡补充（上轮已列 5 张之外的重要遗漏）

| 卡 | defId | 效果 | 位置 |
|---|---|---|---|
| 蒂玛乌斯 | 322003 | 材料≥圣遗物总费 → `deductAllCost` 免费装备（1/回合） | cards/support/ally.ts:59-74 |
| 瓦格纳 | 322004 | 同上对武器 `deductAllCost` | cards/support/ally.ts:84-107 |
| 化种匣 | 323005 | 当前费≥2 的支援牌 −1（1/回合，2 次） | cards/support/item.ts:124-131 |
| 留念镜 | 323006 | 打过的武器/圣遗物/场地/伙伴同名牌 −2 | cards/support/item.ts:153-173 |
| 阿圆 | 322006 | 场地 −2（1/回合） | cards/support/ally.ts:134-141 |
| 高效切换 169 / 战斗计划 172 | — | 切换 −1 / 技能 −1（commons 战斗状态/角色状态） | commons.ts:121-125, 156-160 |
| 匿叶龙（特技） | 313002 | 手牌≤2 时特技 −1 | cards/equipment/techniques.ts:49-54 |
| 七系圣遗物（破冰踏雪等） | 3121xx | 技能/天赋 −1 对应元素 | cards/equipment/artifacts.ts:30-126；另有 :456-522（普攻/战技 −1）、:764-769/:854-859（动态减费）、:938-940 |
| 武器系 | — | 弓 :131-132 战技−2 / 长柄 :143-144 战技−2 / 单手剑 :180 void−2 / 法器 :149,:197,:306-308 | cards/equipment/weapon/* |
| 角色自身 | — | 嘉明 62-63 / 爱可菲 61-62 / 菲米尼 30-31 / 米卡 28,69-71 / 温迪 41,53-70 / 散兵 26-27 / 闲云 58-60 / 绫华 168-170 / 绮良良 132-134 / 芭芭拉 99-101 / 魈 27,52-54 / 莱欧斯利 27,128-132 / 丝柯克 33 / 八重 49-50 / 卡维 69-70 / 千织 118-120 / 云堇 64-65 等 | characters/* |
| 食物/事件 | — | 北地烟熏鸡 83 / :142 / 仙跳墙类 :252-253 / 特技餐 :334-335 / :410-411 / 切换餐 :520-522；事件 :198-199,:620-621,:947-948,:966-967,:1006-1020,:1124-1125,:1825-1826,:1875-1877；秘传 legend.ts:33-34 | cards/event/* |
| 绒翼龙减切换（旧版） | — | v6.5.0 变体 | old_versions/v6.5.0.ts:208-221 |

（全量 239 处 `deduct*` 匹配，上表为代表性摘录；"烈龙哥"未检索到，疑即匿叶龙/绒翼龙一类龙众特技。）

### C. 暴露链路

1. **己方手牌附着随 PbEntity 暴露**：`exposeState` 的 `handCard`（io.ts:633 `exposeEntity(state, c, i !== who)`）→ `exposeEntity` 非隐藏时带 `attachment: e.attachments.map(exposeAttachment)`（io.ts:536-538）；`PbAttachmentState` 含 `definitionId / descriptionDictionary / variableName / variableValue`（io.ts:542-564）。proto：state.proto:105 `repeated AttachmentState attachment = 7`；TS 生成：typings/src/gen/state.ts:102。
2. **对手侧（hide=true）**：`definitionId=0`、`type=UNSPECIFIED`、`attachment=[]`（io.ts:520-523, 536-537）——附着**整体隐藏**，符合隐藏信息口径（对手手牌内容本就不可见）。**后果：对手手牌附着类字段不可能做，只能做己方**。
3. **无效化牌在 availableActions 的形态**：VALID 候选 + `will_be_effectless: true`（见 A.2）。`PlanPlayerIO` 的 `validActions` 过滤（plan-player-io.ts:376）**不会**滤掉它们。
4. **candidateCount 口径**：`= validActions.length`（plan-player-io.ts:495, :600；无合法候选时记 0，:392）。即 candidateCount 只含 `validity===VALID` 候选；CONDITION_NOT_MET/NO_TARGET/NO_DICE/NO_ENERGY/DISABLED 候选在 RPC 里存在但不进计数、不进匹配。无效化牌**计入** candidateCount 且可被选中。
5. **harness 对 willBeEffectless 零消费**：全 plan-oneshot 仅测试 fixture 出现该字段（plan-player-io.test.ts:886）。`candidateMatchesSpec`（action-match.ts:152-204）无此过滤；`classifyThenMissKind`（:249-303）不感知；fallback `costOf` 排序（plan-player-io.ts:582-586）可能把无效牌当"最便宜"选中。

### D. harness 现状对三类附着的覆盖

1. **stateSignature 已含附着**：`planStateSignature`（fields.ts:60-65）= 整份 PbViewState 的稳定序列化 → 己方 `handCard[].attachment`（defId/描述字典/变量值）**逐字节在签名里**。lean 模式经 sig-backfill 回填（sig-backfill.ts:92）。**信息不缺，缺的是消费端**。
2. **fields 系统无手牌附着字段**：白名单 = STATIC_FIELDS（fields.ts:141-154）+ FIELD_PATTERNS（:156-166，`hand.hasCard.<id>` / `hand.countWithTag.<tag>`）+ SEQUENCE 组（:173-193，F3 实体可观察性只覆盖角色状态/召唤/支援/装备/护盾）。求值 :282-295（hand 两个分支）。**没有任何「手牌 X 被附着 Y」字段**。validate 拒未知字段（validate.ts:142,152 走 `isKnownPlanField`）。
3. **digest/prompt 零展示**：`compactStateDigest` 只有 `hand <数量>`（evidence-extract.ts:204），`entityList` 只渲染召唤/支援/战斗状态名（:171-179, 208-218）；`formatChosen` 无费用/无效化（:225-233）；author 牌表详情与 card_detail 模块只有静态 `playCost`（deck-detail.ts:360,374；modules.ts:236-244, 266-271）。
4. **回放兼容性（好消息）**：plan-replay 的 ctx 直接从签名 state 构造（plan-replay.ts:276-297），F3 类字段（读 Pb state）**静态回放无降级**（:287-288 注释明确 F1/F2 才降级）。新增手牌附着字段同属此类 → **回放自动可求值**，不会像 `plan.flag.*` 那样成下界。
5. **thenMiss 分类的现状含义**：无效化牌候选存在且匹配 → 规则"匹配"并打出无效牌（不记任何 miss）；若按 §3 方案过滤后，该卡落入 availability（良性），与"引擎可用性过滤"含义一致，无需新增第四类。
6. **上轮五点结论全部复核有效**：fields-lint 第4类 `checkActionCosts`（fields-lint.ts:598-624）只看 `card_def_id`/useSkill 骰子闸 vs `card-face-table` 静态费（costsOf 只扫 `.costXxx(N)`，card-face-table.ts:245-251），"under" 硬判 `suspected cost mistake`（:570-574）；锚点断言 `costMismatchMessage`（author-anchor-check.ts:275-291）；reflect 注入段 Note（run-plan-reflect.ts:503）；threat 静态费（threat.ts:118-147 建表、:218 预算过滤）；rule-economy.md:21-24 / field-reference.md:172③ 的口径文案。

---

## 2. 第二步：实现方案

### 2.1 统一模型：动态费用修正的三层一标志

```
L0 静态卡面费 ──────────────── definition_cost（proto 注释"原本费用"）
   │  真值来源：card-face-table 静态扫描；author 牌表 playCost
   ▼
L1 手牌附着修正（附着于手牌/牌库实体，随牌持久）
   │  increase / decrease / changeCostType / disableTuning / changeTuningTarget
   │  生效点：availableActions 构造候选时 applyAttachmentModifications（utils.ts:847-926）
   │  RPC 可见：己方 EntityState.attachment[]（state.proto:105）＋合成进 required_cost
   │  harness 该读：stateSignature 的 handCard[].attachment（已在！）＋新 when 字段
   ▼
L2 行动级 deduct（modifyAction0..4，逐动作瞬时求值）
   │  生效点：ActionPreviewer.modifyAndPreview（preview.ts:272-279），执行时重算同源（game.ts:746-753）
   │  RPC 可见：仅 Action.required_cost / validity / autoSelectedDice
   │  harness 该读：候选 requiredCost（已在读）＋ digest 渲染
   ▼
L3 无效化标志（附着 208 或 eventEffectless tag）
      生效点：候选构造（game.ts:1050）→ 执行时丢弃（game.ts:838-845）
      RPC 可见：PlayCardAction.will_be_effectless
      harness 该读：匹配过滤 + chosen 标注 + digest 警告
```

**关键事实**：三层全部**已到达** harness 进程（L1 在 state、L2/L3 在 Action RPC）。方案不需要动 `packages/core`、`proto/*`、`packages/data` —— 全部是 plan-oneshot 侧消费端工作 + 提示词 + lint 口径。

### 2.2 分层落地清单

#### (a) trace / digest 增字段

| # | 改动 | 位置 | 字段（全部增量可选键，旧产物逐字节兼容，先例 = `threat`/`flagsSet`/`intent`） |
|---|---|---|---|
| a1 | `summarizeAction` 增 `effectless?: true`（playCard 且 willBeEffectless 时）与 `costSum?: number`（= `requiredCost` count 求和，含义同 plan-player-io.ts:1084-1086 的 `costOf`） | action-match.ts:322-347（返回类型 :322-328；playCard 分支 :341-342） | `chosen.effectless` / `chosen.costSum` |
| a2 | `PlanTraceEntry.chosen` 类型同步两可选键 | trace.ts:76-82 | 同上 |
| a3 | `formatChosen` 渲染：`playCard X (cost 2)` / `playCard X [EFFECTLESS]` | evidence-extract.ts:225-233 | digest 决策行 |
| a4 | `compactStateDigest` 增手牌附着读数：非空才追加 `handMods[<Name>(<defId>):费用-1/费用+1/赋能/不可调和/无效化 …]`（读 `me.handCard[].attachment[]`，defId→commons 201/202/204/206/207/208 短名，未知附着渲染 defId） | evidence-extract.ts:187-223（parts 拼接 :199-207；`PbStateLite` 类型需给 handCard 条目补 attachment 字段） | digest 局面列；**无附着时逐字节不变** |
| a5 | candidateCount **不改口径**（保持 = VALID 候选数，跨代可比）；如需观察被过滤的无效化候选，在 thenMiss notes 之外由 a7 的分类含义承载，不新增计数字段 | — | 口径文档注记即可 |

#### (b) prompt 文案修订（附 sha 参照值重钉）

| # | 文件:行 | 现状 | 建议措辞要点 |
|---|---|---|---|
| b1 | prompts/rule-economy.md:21-24 | "Gate on the exact cost form … and nothing looser" | 补一条：闸的下界 = **当前生效修正后**的费用；场上存在减费来源（手牌附着 202/206、减费支援/装备/状态）时，用「实体条件 + 较低闸」写**独立规则**，不得把低闸无条件写死；存在增费来源（附着 201）时同理用 `hand.<card>.attached.201 == false` 或调高闸。 |
| b2 | prompts/rule-economy.md:28 | "**an unplayable card produces no candidate anyway**" | **事实错误，必改**：补充例外——被赋予无效化（attachment 208 / eventEffectless）的牌**仍产出 VALID 候选**（带 will_be_effectless），引擎不替你挡；harness 匹配层会跳过（见 c3），但起手/换牌等其它决策仍应知晓。 |
| b3 | prompts/field-reference.md:172 ③ | "a cost condition below the action's real cost … 死规则" | ③ 补：real cost = 卡面费 **± 当前生效附着/减费效果**；写低于卡面费的闸时必须在 when 里同条件声明减费来源（否则 lint 仍会报 suspected cost mistake）。 |
| b4 | prompts/field-reference.md（§Board entity fields 后，:193-198 区） | 无手牌附着字段文档 | 新增小节「Hand-card attachment fields（self only）」：`hand.attached.<attDefId>` / `hand.<cardDefId>.attached.<attDefId>` / `hand.countAttached.<attDefId>`，附附着 defId 词表（201 费用增加/202 费用降低/204 电击/206 赋能/207 不可调和/208 无效化）与"对手手牌附着物理不可见"的说明。 |
| b5 | cli/run-plan-reflect.ts:503 | Note 只讲静态费口径 | 末句补："Gates written against a cost modified by an on-board source (hand attachments 201/202/206, or a deduct effect from a support/equipment/status named in the rule's own when) are downgraded to informational findings, not cost mistakes." |
| b6 | prompts/plan-schema-spec.md / anchor-system.md | costAssertion = 卡面费 | 明确：costAssertion 一律按**卡面静态费**书写；减费后实付不属于锚点断言对象（避免与 d1 容差双重口径）。 |

prompt 改动会打破 `cli/plan-prompts.test.ts` 的 sha 参照值（OFF_BASELINE 与 ON 六条）——按 2026-09-18 P2-4 先例重钉并在测试注释更新复现命令。**b1-b4 同属"费用修正可见性"一个主题批，建议同一批改、一次重钉**。

#### (c) fields-lint / 匹配层改造

| # | 改动 | 位置 | 规则 |
|---|---|---|---|
| c1 | card-face-table 增**费用修正证据扫描**（`CardFaceDef.costMods?: { deducts: boolean; attaches: boolean; effectless: boolean }`）：块内出现 `.deductOmniCost(`/`.deductVoidCost(`/`.deductAllCost(`/`.deductCost(` → deducts；`c.attach(`/`attachCostIncrease`/`attachCostReduction`/`IneffectiveWhenPlayed`/`Empowerment`/`NoTuningAllowed` 标识符 → attaches；`.makeEffectless()`/`eventEffectless` → effectless。行锚定宽松匹配（`.do()` 闭包内也算——证据用途是"该卡**可能**产生修正"，宁宽勿漏，与 lint ③④ 遇 anyOf 整组跳过的"宁漏不误判"分工不同） | card-face-table.ts（扫描区 :215-294；`CardFaceDef` 类型区） | 为 c2/d1/e1 提供"X 是费用修正源"的机械判据；commons.ts 的 201/202/206/207/208 按 defId 硬编码小表（数据侧单一事实源，注释指向 commons.ts:181-279） |
| c2 | `checkActionCosts` 的 **under 降级**：报 `suspected cost mistake` 前，先扫该规则 when 的实体条件——(i) `self.supports.has.<id>` / `self.active.hasStatus.<id>` / `self.characters.*.hasStatus.<id>` / `*.equipped.<tag>` 且该 id/tag 在 c1 证据中 deducts=true；(ii) 新增的 `hand.<card>.attached.202/206` 条件。匹配到 → 文案降级为 informational（"below card-face cost, but the rule names a cost-reduction source — verify the reduction actually covers this action"）；`hand.*.attached.206`（赋能，费用变任意骰）匹配到时**元素闸整腿跳过**（费型已改写，比较无意义）。over 判据不动（预留骰含义仍成立） | fields-lint.ts:598-624（`checkActionCosts`）、:570-574（`gateFinding`）、:558-568（`compareGateVariants`） | 消灭"正确减费感知闸被判错"的假阳性；静态费闸在减费场上的假阴性由 b1/b3 文案 + reflect Note 承担 |
| c3 | **无效化候选过滤**：`candidateMatchesSpec` 对 `playCard` 且 `willBeEffectless===true` 的候选**默认不匹配**，`ActionSpecV1` 增可选 `allow_effectless?: boolean` 逃生口（默认 false）。`classifyThenMissKind` 的 `sameCase` 候选集同步排除无效化候选 → 钉死该卡的规则落空归 **availability（良性）**，含义 = "该卡此刻不可有效打出"，与引擎可用性过滤同列 | action-match.ts:152-204（过滤）、:249-303（分类，sameCase 构造 :255）；game-plan-v1.ts:79-107（ActionSpecV1 新键）；validate.ts（新键白名单） | 行为变化只发生在无效化场景（当前测试样例未涉及）；规则不再"匹配并白打一张无效牌" |
| c4 | fallback 避开无效牌：`applyActionFallback` 的 `costOf` 排序与 `validActions[0]` 兜底前，先过滤 playCard+willBeEffectless（全无效时才放行）；`applyBaselineFallback` 不动（baseline 自己看候选） | plan-player-io.ts:577-615 | 与 c3 同批；含义注释加进 fallback 大注释块（:543-564） |
| c5 | digest 层无效化标注 = a3/a4（此处不重复） | — | — |

#### (d) anchor 断言容差

| # | 改动 | 位置 | 规则 |
|---|---|---|---|
| d1 | `costMismatchMessage` 暂**不加数值容差**（锚点口径已定为卡面静态费，见 b6——容差会引入"减费源是否覆盖"的不可判定问题）；只做**分类细化**：断言费用 = 卡面费 −1 且牌表/通用附着词表存在减费源时，issue 的机械归类从 `cost-mismatch` 改标 `cost-mismatch-reducible`（informational，进 firstAttemptIssues 但不计强阻断——沿用既有 category 机械归类通道扩展） | author-anchor-check.ts:275-291（文案）、:79 附近（category 归类） | 与 c2 同一证据表（c1）；保守方向：只细化分类，不放行错误断言 |

#### (e) threat.ts 修正

| # | 改动 | 位置 | 规则 |
|---|---|---|---|
| e1 | **第一步（口径声明，必做）**：文件头注与 prompts 的 threat 说明补一句——成本取 GameData 静态费，**不含对手减费**（含附着与行动级 deduct；对手手牌附着物理不可见）→ `burstReady/burstP/lethal/lethalP` 在对手有减费时为**下偏估计**（与"上界"口径相反方向，必须显式声明） | threat.ts:1-30 头注；prompts/plan-schema-spec.md 的 opp.threat 条目；文档 §3.4 | 零行为变化 |
| e2 | **第二步（可选增强，P4）**：`buildThreatProfile` 调用侧传入对手可见实体（support/combatStatus/角色装备），用 c1 证据表识别 deduct 源，对 `totalDice` 做下界修正（每识别到一个恒常 deduct 源 −1，`deductAllCost` 类（蒂玛乌斯/瓦格纳）只对对应 tag 技能/牌生效——threat 只算技能，实际影响小）；识别不出保持现状 | threat.ts:118-147（建表）、:210-223（`maxSkillDamage` 预算过滤 :218）、resolveThreatField 调用点 | 只做"恒常、机械可判"的修正；条件性 deduct（每回合 1 次/材料不足）不修正，宁保守 |

#### (f) fields 系统新增 when 字段

新增三个字段形态（全部读 PbViewState 的己方 `handCard[].attachment`，**静态回放自动可求值**，见 D.4）：

| 字段 | 类型 | 含义 |
|---|---|---|
| `hand.attached.<attDefId>` | boolean | 己方任一手牌带该附着（如 `hand.attached.208 == true` = 有牌被无效化） |
| `hand.<cardDefId>.attached.<attDefId>` | boolean | 指定卡的某张拷贝带该附着（减费感知闸的核心写法：`hand.312010.attached.202 == true` + `dice.geo+omni >= 2`） |
| `hand.countAttached.<attDefId>` | number | 带该附着的手牌数（层数不可见时按牌计；附着 variableValue（层数）经 `variableName/variableValue` 可取，v1 不暴露层数，只按牌计数） |

落点：
- fields.ts:156-166 `FIELD_PATTERNS` 或 :181-193 `SEQUENCE_FIELD_PATTERNS` —— **建议入 SEQUENCE 组**（与 F3 实体可观察性同族，`--sequence-fields off` 控制臂可整批拒收保持 prompt 字节 parity；`isKnownPlanField`/`isSequencePlanField` 免改签名）。
- fields.ts:282-295 求值区加三分支（读 `self.handCard`；对手侧字段**不提供**——hide=true 物理不可见，D.2）。
- validate.ts 无需改（走 `isKnownPlanField`）；plan-replay.ts 无需改（ctx 直接读 state，:276-297）。
- 附着 defId 词表进 field-reference.md（b4）与 prompts/sequence-fields.md（若入 SEQUENCE 组）。

### 2.3 测试与口径同步

**测试**（全部 colocated `*.test.ts`）：

| 改动 | 测试文件 | 用例要点 |
|---|---|---|
| a1/a2 | plan-player-io.test.ts（trace 形状钉扎既有传统） | 无效化/普通候选的 chosen 新键；无新键场景与旧形状逐字节一致 |
| a3/a4 | evidence-extract.test.ts | 带附着 handCard 的 digest 行；无附着时旧 fixture 字节不变 |
| c1 | card-face-table.test.ts | deduct/attach/effectless 三类证据扫描（蒂玛乌斯/汐印堡/裁定之时样例） |
| c2 | fields-lint.test.ts | under 闸 + 减费源条件 → informational；无条件 → 仍 suspected cost mistake；赋能条件 → 元素闸跳过 |
| c3/c4 | action-match.test.ts / plan-player-io.test.ts | 无效化候选不匹配、allow_effectless 放行、分类归 availability、fallback 不选无效牌 |
| f | fields.test.ts（模式 :300-340 既有风格） | 白名单正/反例 + resolvePlanField 求值（含"无附着 = false"、引用不存在 = false） |
| b1-b6 | cli/plan-prompts.test.ts | sha 参照值重钉（OFF/ON 两组） |
| d1 | author-anchor-check.test.ts | 可归类减费的 cost-mismatch → 新 category |
| e1/e2 | threat.test.ts | e2 实装时：带 deduct 支援的对手画像预算修正 |
| 回放 | plan-replay.test.ts | 新字段在静态回放可求值（无 F1/F2 式降级） |

**口径文档同步**（`packages/gi-agent/docs/oracle-free-harness-metrics.md`，改计数口径/产物 schema 的既有纪律）：

- 顶部 changelog 行 + §3.2（chosen 新键、无效化过滤与 availability 归类口径、candidateCount 不变声明）
- §3.3（不新增计数——显式声明）/ §3.4（threat 口径声明，e1/e2）
- §5.2/§5.3（digest 新列 handMods、决策行 cost/EFFECTLESS 渲染）
- §5.6 + §10.10/§10.11（第4类 lint 的减费降级判据与文案、赋能跳腿）
- §6（fields 新字段白名单、anchor category 细化）
- §10 新增一条已知偏差：e2 未实装前 threat 不含对手减费 = 下偏估计
- `packages/gi-agent/AGENTS.md` 的 plan-oneshot 行（新 lint 判据/新字段族一句话）

### 2.4 风险与兼容

1. **旧产物兼容**：a1-a4 全部增量可选键，先例 = `threat`（trace.ts:83-89 注释）/`flagsSet`/`intent` 两键——旧 trace/summary 逐字节兼容，消费侧按可选处理。digest 渲染只在"有附着/有无效化"时变化，当前语料（无附着样例）逐字节不变。
2. **行为变化面 = c3/c4 唯一**：只在无效化机制实际出现的对局生效（梅洛彼得堡 321018 / 裁定之时 330006 / 严禁通行 301018 出场的对局）。此前这些场景的行为是"打出无效牌白扔一动"——变化方向明确为修复。跨代可比性注记入文档 §3.2。
3. **candidateCount 口径不变**：过滤发生在匹配层而非候选计数层，trace 的 candidateCount 与历史口径一致（VALID 候选数），thenMiss 分类内部排除无效化候选只在分类含义内生效。若未来要观察"因无效化被过滤"的量，走 thenMissAvailability 既有多重集差口径即可读出，不新增字段。
4. **fallback 含义钉扎**：c4 改动需在 fallback 大注释块（plan-player-io.ts:543-564）补口径，并加"fallback 含义钉住"用例——该注释块明确记录过"不改第二腿"的裁定历史，本次只加无效化避让、不动 declareEnd 优先与最低费第二腿含义。
5. **prompt sha 参照值**：b 组改动 = 一次重钉（plan-prompts.test.ts），与 2026-09-18 P2-4 同流程；不要把 b 组拆成多批，避免多次重钉。
6. **隐藏信息边界**：对手手牌附着不可做字段（hide=true，D.2）；threat 的对手减费只能覆盖**可见**来源（支援/战斗状态/装备），e2 文案不得暗示覆盖附着。
7. **赋能的费型改写**：`changeCardCostType(Void)` 使元素闸判断失效——c2 的"整腿跳过"必须先于 under/over 比较，否则会批量误报。

### 2.5 优先级排序（性价比/风险）

| 序 | 批次 | 内容 | 理由 |
|---|---|---|---|
| **P0** | b1+b2+b3+b5（+一次 sha 重钉） | 提示词事实错误与口径止血 | 零代码风险；rule-economy:28 是明示的事实错误；b1/b3 直接止住"减费感知闸被提示词判死"的反向教导 |
| **P1** | c3+c4+a1+a2+a3（含测试） | 无效化全链路：匹配过滤 + fallback 避让 + trace/digest 标注 | 唯一会产生**错误动作**（白打无效牌）的缺陷；行为变化面被机制稀有性自然隔离 |
| **P2** | f（新字段）+ b4 + a4 + c1 | 手牌附着可见性：when 字段 + digest 渲染 + 证据扫描 | 纯增量、回放免改；落地后 LLM 第一次能写出减费/增费/无效化感知规则 |
| **P3** | c2 + d1 + e1 | lint 降级 + anchor 分类细化 + threat 口径声明 | 依赖 c1 证据表；消假阳性，不改任何执行行为 |
| **P4** | e2（可选） | threat 对手减费下界修正 | 收益面窄（只影响 opp.threat.* 精度），实现复杂度高，最后做或不做 |

---

## 附：调查边界声明

- 全部为静态阅读结论，未改任何文件、未跑 build/test。
- 引擎侧结论经 `game.ts → preview.ts → utils.ts → io.ts → proto` 五环节调用点闭环确认。
- 「当前测试样例未涉及附着」与任务书一致：附着机制相关卡（汐印石 321036、霜月之坊 321037、那夏镇 321038、月矩力 321039、菈乌玛、爱诺、伊涅芙、月兆系）均为 v6.4+ 数据，现行语料以 ≤v6.3 环境为主。
