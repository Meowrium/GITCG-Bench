# Agent Note: 反应意图执行与骰面规划（on/off 对照）

Status: implemented —— `then.reaction_intent`、重投目标、动态调和与 pending 复核已接入执行侧；最终 160 局批跑的预注册过程验收 pass，不表示机制强度成立

> 最终读数（2026-11-12）：160 局批跑，`finalDeliveryAllowed=true`、主验收 verdict=pass；这是预注册过程验收的通过，不是强度证明。两格 stale 均为空，重复技能清零。实验产物在 `packages/gi-agent/output/reaction-intent-20261112/`（运行产物目录，不纳入版本控制）。设计提案见历史提案 `2026-11-12-reaction-intent-dice-planning.md`（当前分支未收录，见分支 `feature/reaction-intent-dice-planning`）。

## Problem

`GamePlanV1` 里唯一能写反应的地方是 `then.prefer_reaction`，它只作为同规则多候选的 0.5 权重进入 `candidateTieBreakScore`，既不参与 `when` 求值，也不比较“切人后打技能”和“留在当前角色打技能”。重投规则只有 `keepElements` 与 `minKeep`，调和弃牌只有赛前写死的名单，两者都读不到本拍的手牌与骰面。

要回答的问题是：在既有规则链上增加一份可选的反应意图声明后，执行侧能否按声明完成重投保留、切人、调和与下一拍复核，并且不弃掉本轮还要用的牌。问题不包括这套机制是否提高胜率。既有 `R-switch-skill` 一类规则取到的多是普攻，反应不发生，它的读数不能用来回答“切人后打战技值不值得”。

## Decision

给既有 `switchActive` 规则的 `then` 增加可选键 `reaction_intent`。规则仍按层主序、`priority` 升序与首条胜出规则选中，选中后执行侧只做三件事之一：七条机械前提不满足则否决这次切人；前提满足但两条线的比较判定“留下”则改打 `directSkillDefId`；其余维持切人。否决与替代都不置 `sets` / `setsTurn`，归因仍记原切人规则。

重投目标挂在 `opening.reroll[].objective`，动态调和挂在 `then.discard.dynamic`，两者只在声明后改变行为。批次配置增加 `reactionIntent.enabled`，默认关闭；关闭时三个键全部走旧路径。

on/off 两臂引用同一棵带意图的树与同一个 `planId`，差异只有执行开关和输出目录。这样两臂的规则内容、牌的取舍与骰预算段都不变，读数差异只来自执行逻辑。

## Implementation

### 声明与校验

`then.reaction_intent` 只允许出现在 `action_case === "switchActive"` 且 `then.target` 是角色 definition id 的规则上。字段为 `reaction`、`skillDefId`、`directSkillDefId`、`maxTunings` 与 `protectCardDefIds`；切人目标就是 `then.target`，不在意图里重复。`validate.ts` 校核：`reaction` 在 `PREFER_REACTION_NAMES` 内；`skillDefId` 是目标角色的主动技能；`directSkillDefId` 是牌表内某个角色的技能且不等于目标；`maxTunings` 在 `0..MAX_TUNING_REACH_K`；`protectCardDefIds` 非空且都在牌表内；`objective` 与 `dynamic` 的取值是闭集。声明了 `objective` / `dynamic` 但计划里没有带意图的切人规则时，只给一条 warning，不阻止写入文件。

### 切人决策：否决、留下、维持

七条前提只读己方可见的 state、`GameData` 与状态副本：目标角色存在且不是当前出战；能量满足技能需求；技能属于目标角色且目标身上没有 `disableSkill` 附着；扣除切人的 1 枚骰后可付；在 `maxTunings` 内按“先切后调”与“先调后切”两种顺序计算调和后可达；本拍确实轮到我方动作且未宣布结束；在浅拷贝状态副本上取到技能候选，其 preview 的反应名包含目标反应。任一条不满足则本拍切人候选被移出，规则链继续往后走，原因写入 trace 的 `reaction_intent.reasons`。

状态副本只复制 `players`、`characters`、`entities` 一层引用，把 `players[side].activeCharacterId` 指向目标角色，再用 `legalActions` 做单拍枚举，不执行切人、不展开对手行动。副本不可得时意图不启用并维持切人，不用静态伤害表顶替。

两条线用同一组 preview 读数比较。落地时把伤害项换成每慢行动伤害：切人后还要再打一次技能，共两次慢行动；直接技能只有一次。这个折算避免为 +1 点伤害交出一整次行动权，与设计提案里“原始伤害严格更高才换”的写法不同。比较顺序是斩杀、每慢行动伤害、目标反应、费用，全等时留下。留下线胜出时执行 `directSkillDefId` 的 `useSkill` 候选，归因仍记那条切人规则。

### 重投目标

`DiceObjective` 由计划里的意图生成。意图线的需求是切人 1 枚加 `skillDefId` 的费用，回退线是 `directSkillDefId` 的费用。某条线当前可精确支付时保留 `chooseDice` 选中的骰位；两条都不可付时优先保留意图线需求里出现过的骰面，回退线只保留 `chooseDice` 掩码为真的骰位；最后用“当前骰面减去被重投的骰位”对两条线各跑一次 `payableOf`，如果两条都变得不可付而原骰面至少一条可付，就退化为只保那条可付的线。`UNSPECIFIED` 与 omni 恒保留，`minKeep` 照旧按骰序补留。找不到带意图的切人规则时保留静态骰面，trace 记 `diceObjective.noTarget`；技能索引读不到或计算异常时退回静态保留面，`diceObjective` 不带 `line`。

plan-replay 侧同步了这条重投保留集（`planDiceObjective`）；动作侧的反应意图（否决/留下/切人）、pending 复核与动态调和没有在静态回放里复现，按 P1-9 记为延后项。

### 动态调和

`then.discard.dynamic: "reaction_intent"` 只改变“这一拍该保护谁、先弃谁”的内容来源，名次与禁弃判定的实现仍在 `action-match.ts` 的 `tuningDiscardAllowed` / `dynamicTuningDiscardRankOf` 一处。禁弃面是 `protectCardDefIds`、计划引用牌、唯一防守应答与下一拍技能必需件的并集；名次从先弃到后弃是重复富余、当前不可付且无意图、本拍无消费窗口、其余。规则同时写了静态名单时，静态名单先执行，动态判定只在静态名单放行的候选里排序。没有一张能安全弃的牌时放弃这次调和，不硬选关键牌。

### pending 复核

切人执行后，我方本轮下一个行动点会重新读当前 state：目标角色仍在场、技能归属正确、能量与骰面够付时执行预定技能；只差不超过 `maxTunings` 次调和时先调和一次，pending 保留到下一拍再复核；角色、能量、技能或骰面失效时清空 pending，回退普通规则链并记 stale。复核不缓存上一拍的 preview，也不做多步展开。

成功执行预定技能后清空 pending。最终批次的两格 stale 都为空，重复技能清零。

GamePlanV2 的 pending 接管跳过 A–C 产出的局部规则链与脚本步：A–C 与链构造仍会跑，但 pending 选中的动作不经过这条链。这是已记录限制；本实验的两棵树都是 GamePlanV1，没有覆盖 V2 路径。

### 批次开关与 trace

`batch-runner.ts` 增加 `reactionIntent?: { enabled: boolean }`，只传给主计划侧的 `PlanPlayerIO`；对手侧不接。配置里出现该对象时 `enabled` 必填，写错类型在开跑前报错，避免 on/off 两臂静默变成同一档。`enabled !== true` 与不传都走旧路径。

trace 只有两个增量可选键：动作条目的 `reaction_intent`（`decision`、`reasons`、`stale`、`lines` 等）与重投条目的 `diceObjective`（保留与重投的骰面、目标规则、可付读数）。两者都不新增条目，也不改既有计数。`chosen.previewReactions` 是第三个增量键，受 `reactionIntent.enabled` 控制（P1-8）：开关打开时才写；off 臂不写。无意图的树在 `enabled=true` 且发生反应时同样会写这个审计键，所以兼容口径是“除 `reaction_intent` 与 `previewReactions` 外与旧路径一致”，不声称无意图树的 on/off trace 永远逐字节相同。

## 实验设置

受测树是 d4 批次的莫娜、菲谢尔、纳西妲牌组，对手是雷泽、重云、北斗的 shared-r0 树。ds-d4 来自 deepseek-flash，带意图的树 `planId = 02893fde4e27`（加意图前 `a2c762ee64d0`）；qw-d4 来自 qwen3.8-flash，带意图的树 `planId = f32d631622a5`（加意图前 `160de3042bef`）。ds-d4 只在既有规则上新增声明键；qw-d4 另外新增两条带意图的切人规则。两棵树都没有改既有规则的 `when`、`priority` 与 `then` 键。

两档配置引用同一份 `plans/<cell>/plan.reaction-intent.json`，除 `reactionIntent.enabled` 与 `outDir` 外逐键相同。ds-d4 的 seed 是 `20270111`–`20270130`，qw-d4 是 `20272111`–`20272130`；`alternateFirstPlayer: true` 与 `seatPairs: true`，每个 seed 跑两局，主计划分别执 side0 / side1 一次，共 20 个 seed 簇 × 2 座次 = 40 局/臂。四个臂合计 160 局。

两臂由同一工作树的同一份代码执行，没有单独记录 commit id。两棵树的意图声明由人工写入树副本，技能与卡牌 definition id 取自牌表；没有调用起草或反思模型，`manifest.json` 的 `zeroLlm` 为 `true`。批次配置没有 `searchGate` 或其他搜索参数，执行侧只做单拍候选枚举，不预测未来骰面，也不做多步反事实。

## 最终读数

以下数字来自最终 160 局批次，`finalDeliveryAllowed=true`、主验收 verdict=pass。两格分开读，不跨格合并；百分比的分母写在括号里。

| 读数 | ds on | ds off | qw on | qw off |
|---|---|---|---|---|
| 完成局 | 40 | 40 | 40 | 40 |
| 胜率 | 100.0% | 100.0% | 100.0% | 100.0% |
| 意图生效点 | 112 | 55 | 141 | 51 |
| 决策分布 | stay=6 · switch=106 | switch=55 | stay=7 · switch=134 | switch=51 |
| 重投满足率 | 98.2%（221/225） | 96.4%（215/223） | 98.1%（263/268） | 97.8%（262/268） |
| 切人兑现率 | 100.0%（53/53） | 74.5%（41/55） | 100.0%（67/67） | 74.5%（38/51） |
| 调和兑现率 | 100.0%（6/6） | 100.0%（16/16） | 60.0%（15/25） | 46.2%（12/26） |
| 动态腿关键牌误弃 | 0.0%（0/58） | n/a（动态腿未行使） | 0.0%（0/110） | n/a（动态腿未行使） |
| stale 原因 | — | — | — | — |
| 执行器目标与离线目标不一致 | 0 | — | 0 | — |

分析器逐格状态：ds-d4 与 qw-d4 的重投、切人、调和三项都是 PASS。重投满足率要求严格高于 off：ds-d4 高 1.8pp，qw-d4 高 0.37pp（263/268 对 262/268，高 1 个点）。qw-d4 的 off 差额来自 `game-0010` round2 side1：该点选到 `global:12.4` 且 14012 不可付。不是持平，也不是下降。其余兑现率要求不低于 off，切人与调和都满足。执行器目标与离线目标不一致的点数在两格都是 0。

硬性否决项在两格都是 PASS：动态腿误弃 0/58 与 0/110；off 臂静态腿误弃 0/81 与 0/153；另有 34 / 33 次弃牌匹配到动态保护面但该拍没有启用 `dynamic`，按分析器口径是 warning，不计入误弃。

on 臂的切人兑现率读 trace 与 state 日志；重投满足率是 on/off 同口径的离线复算（链序第一条意图规则，不评估 `when`），执行器读数只作诊断；调和兑现率是 `reaction_intent` 决策点加 state 日志的离线复算。off 臂不写 `diceObjective`，但重投满足率仍有离线复算读数，不是 n/a；off 臂的意图生效点、切人兑现率与调和兑现率都是同一份计划的离线判定（`basis = offline-plan-rule`），口径与 on 臂不完全等价。两臂的 `stateCopyAvailable` 均为 0 次不可得。

回退原因分布（on 臂）：ds-d4 为 `stay_damage_per_action=6`、`stay_line_unavailable=38`、`switch_damage_per_action=9`、`switch_kill=4`、`switch_target_reaction=2`；qw-d4 为 `stay_damage_per_action=7`、`stay_line_unavailable=50`、`switch_damage_per_action=5`、`switch_kill=10`、`switch_target_reaction=2`。`stay_line_unavailable` 表示留下线的技能不属于本拍出战角色，意图只做前提校验并维持切人，不参与两条线比较。

四组胜率都是 100%，配对差 0.0 个百分点，seed 簇 bootstrap 95% 区间是 `[0.0, 0.0]`。这个批次没有分辨胜率差异的能力，胜率只作背景，不参与主验收，也不写成“证明”或“否定”。

主验收 pass 只表示预注册过程约束满足：重投严格高于 off、切人与调和不低于 off、关键牌没有误弃。它不表示机制强度成立，也不表示这套机制在别的牌组或对手上同样有效。

## 目标反应的记录

意图技能动作点（stay 拍自己打的 `useSkill`，或切人后同一轮第一个匹配到意图的 `useSkill`）在 ds-d4 是 53 个（on）/ 41 个（off），在 qw-d4 是 67 个（on）/ 38 个（off）。`previewReactions` 有键/缺键：ds-d4 为 53 / 0 与 0 / 41，qw-d4 为 67 / 0 与 0 / 38。off 臂没有该键；无意图树在 `enabled=true` 且发生反应时也会写这个审计键，所以两臂的覆盖率不能并列比较。

on 臂有键的动作点里，preview 含目标反应 / 不含目标反应的分别是 53 / 0 与 67 / 0。`previewDamage` 合计：ds-d4 为 193（on）/ 145（off），qw-d4 为 278（on）/ 163（off）。状态日志可用的局是 40/40，日志记录到的反应种类：ds-d4 是 `electro_charged=4`、`quicken=94`（on）与 `electro_charged=6`、`quicken=77`（off）；qw-d4 是 `quicken=76`（on）与 `quicken=60`（off）。意图技能轮 / 其中记录到目标反应：ds-d4 为 53 / 53 与 41 / 41，qw-d4 为 67 / 67 与 38 / 38。

日志只能做到轮级交叉核对：状态日志的变异流不含技能归属，无法把某个反应逐拍归到某个技能；日志缺失记未测，不当作 0。

## Alternatives considered

- **顶层 `reactionIntents[]` 数组**：放弃。数组序会变成第二套隐式优先级，与首条胜出规则冲突；数组自己产出的动作没有规则承载，只能写 `matchedRule: null` 的条目。
- **on/off 各用一棵树**：放弃。两棵树的规则内容不同，读数差异无法只归给执行开关；本实验要比较的是同一份声明在开、关两种执行下的行为。
- **用 off 臂的执行读数做对照**：做不到。off 臂不生成 `diceObjective`，也没有 pending 执行路径；重投满足率只能用同一口径的离线复算，切人与调和只能用离线判定，不能当作执行读数。
- **在状态副本上真的执行一次切人再取我方候选**：放弃。切人是慢速行动，执行完就轮到对手，单步之内走不到我方下一个技能；那一步需要对手行动模型，正是本轮不做的展开。
- **用 `structuredClone` 深拷贝 `GameState`**：放弃。`GameState` 含函数与 unique symbol，深拷贝会抛错；浅拷贝视图加单拍枚举已经够读候选与 preview。
- **用静态伤害表与转写的反应名表替代 preview**：放弃。表判不了合法性，也判不了这一拍的反应；副本拿不到时直接不启用，比用表顶替更保守。
- **按原始伤害比较两条线**：放弃。切人后还要打一次技能，按原始伤害比较等于为很小的伤害差白送一次行动权；落地改为每慢行动伤害。
- **没有安全弃牌时仍然调和**：放弃。那会弃掉本轮还要用的牌，属于可判的确定损失；实现选择放弃这次调和并记 `no_safe_discard`。
- **运行时问模型“该切还是该打”**：放弃。每拍一次模型调用无法复现，也无法离线对账，与本轮不新增真实受测调用的约束冲突。

## Consequences

- 预注册主验收 pass，`finalDeliveryAllowed=true`。这只说明过程约束满足，不是强度证明；不能把 pass 写成机制有效或可外推。
- qw-d4 的重投只高 1 个点（+0.37pp），接近持平；主验收按“严格高于”判过，但这个差距很小，不能读成强度提升。
- 每臂 40 局、四组胜率都是 100% 的批次没有分辨强度差异的能力。胜率只作并列背景；主验收读的是重投满足、切人兑现、调和兑现与关键牌误弃这些过程读数，过程读数齐备也不等于机制有效。
- off 臂的切人与调和兑现率来自离线判定，不是执行读数；两臂的百分比不能当作同一口径下的因果对照。
- plan-replay 只同步了重投保留集；动作侧的反应意图、pending 复核与动态调和按 P1-9 延后，静态回放不能用来判断这个能力的收益。
- 实验只覆盖莫娜、菲谢尔、纳西妲对雷泽、重云、北斗的 r0 对手树，只覆盖这两个模型起草的 d4 计划。不能外推到其他牌组、其他对手、其他 r0 树或 GamePlanV2。
- GamePlanV2 的 pending 接管跳过 A–C 产出的局部规则链与脚本步，这是已记录限制；V2 计划上的 pending 行为没有在本实验里验证。
- 切人线的读数来自“若此刻已在该角色上”的副本，不是真的切完再打：切人的 1 枚骰单列，对手随后的行动不建模。兑现率与 stale 读数就是这段偏差的度量。
- 声明了意图的树在切人被否决时记 `thenMiss`，这类树的 thenMiss 读数不能与不声明意图的树直接比较；`reaction_intent.reasons` 承担这部分解释。
- 给某条规则加 `reaction_intent` 会改变该树的 `planId`，跨代对比要按 `planId` 分代。批次打开 `reactionIntent: on` 后，重投、调和与切人读数就与关闭该开关的批次分属两套口径。
- 每个动作点多一次浅拷贝与一次单拍候选枚举，调和次数上限乘骰位数的费用判定也在这条路径上；本实验没有测对局时长，只记录这个计算量。
- off 臂不写 `previewReactions`；无意图树在 `enabled=true` 时也会写这个审计键。兼容口径是除 `reaction_intent` 与 `previewReactions` 外一致，不声称无意图树的 on/off trace 永远逐字节相同。
