# 能力差距排查方案：引擎、卡牌数据、LLM 管线

性质说明：本文是待执行的排查计划，不是对当前行为的描述。执行结束后把结论写进单独的记录文档，本文只保留方法与分工。

## 要回答的三个问题

第一，哪些玩家选择项引擎有、计划语言写不出。第二，哪些规则写得出来、但永远匹配不到任何候选，而且校验不报。第三，哪些决策依据引擎已经给出、决策记录里却读不到。

## 问题归属判定

先用下表判定问题属于哪一层，再决定查什么；判不出归属的记为「未分类」，单独成段，不要硬塞进某一层。

| 现象 | 归属层 | 先查 |
|---|---|---|
| 想写的规则在计划语言里找不到字段或键 | 表达面 | `game-plan-v1.ts` 的封闭集、`fields.ts` 的字段白名单 |
| 规则写了，但整批对局里一次都没被选中 | 数据目标面 或 校验缺项 | 卡牌目标分类、`validate.ts` 的硬校验清单 |
| 规则被选中了，但记录里看不出选了什么 | 读数链路 | `trace.ts` 的 `chosen`、`formatChosen`、`chosenEqualsEngine` |
| 记录能看，但模型反复写错同一件事 | 提示词 或 模型 | 提示词与数据的一致性、多模型采样 |
| 引擎给出的候选本身与规则无关 | 引擎 | `core` 的目标枚举与 `preview` |

## 总产出：一张五列矩阵

行是能力项（卡牌目标、技能目标、伤害预览、骰面、弃牌、状态附着、换人、费用修正等），列分别是「引擎提供」「计划语言可写」「决策记录可读」「校验可判死」「提示词已说明」。每格填「有 / 无 / 未测」。凡是需要而填「无」的格，就是一条待报告的问题；填「未测」的格要给排期。

## 排查线一：玩家选择项清单

目标是把「打出每张牌、使用每个技能时玩家需要选什么」变成机器可读的清单。

A1 静态分类。写 `packages/gi-agent/scripts/audit/capability-gaps/card-target-census.ts`，遍历某个版本的全部卡牌定义，取打牌技能后调用 `initiativeSkillConfig.getTarget(undefined, undefined)`。返回 `[{ targets: [] }]` 说明这张牌没有逐目标候选；抛错说明它有目标来源，需要真状态求值。再用 `card-face-table.ts` 解析数据源码里的 builder 链，把有目标来源的牌分成「每个我方角色各一个目标」「全体我方角色」「指定查询」三类。`validate.ts` 里已有的同类探针可以直接复用。

A2 实测枚举。写 `candidate-census.ts`，从 `output/plan-oneshot/**/game-*/game_state_log.json` 读出状态日志（`deserializeGameStateLog(data, raw)`），取 `canResume` 且 `state.phase === "action"` 的暂停点，调 `src/mcts/engine-step.ts` 的 `legalActions(state)`，按 `cardDefinitionId` 汇总每个候选的 `targets`（实体编号经状态映射回角色定义编号）。

A3 判据。静态分类与实测枚举必须一致；不一致的牌就是问题，典型原因是目标集合随场面变化（支援区满时的顶替目标就是这种）。同时记录每张牌「可写的 target 集合」与「实际候选的 target 集合」是否相等。

A4 技能目标。同一套枚举对 `useSkill` 做一遍，重点看多段伤害与群攻技能的 `mainDamageTargetId` 与 `targetIds` 关系，确认「打非出战角色」这类规则能匹配到什么。`action-match.ts` 的 `matchTarget` 对数字 target 只要求 `targetIds` 里任意一项与之相等，这一点要在报告里写清楚。

产出：`output/capability-gap-audit-<date>/card-target-census.json` 与一张按类别计数的表。

## 排查线二：表达面与候选面的交叉表

目标是把每一条硬过滤单独拿出来，验证「满足条件的候选存在时能选中」和「不可能满足时校验会报」。

B1 逐项可满足性。对 `candidateMatchesSpec` 的每个硬过滤（`action_case`、`card_def_id`、`card_tag`、`require_tag`、`skill_type`、`skill_def_id`、`target`、`damage_min`、`kills`、`discard` 的三条腿、`allow_effectless`）各写两条规则：一条应当匹配若干候选，一条因构造原因不可能匹配。前者在捕获状态上跑匹配器，确认真的选中；后者过 `validate`，确认报了问题。写一个 `matcher-facets.test.ts` 把这些用例钉住。

B2 死规则判定。判断一条规则在任何状态下都不可能被选中：卡牌目标分类来自线一，`target` 编号必须在该牌的可选目标集合里；`skill_def_id` 必须属于会出场的角色；`card_def_id` 必须在牌组里；条件的角色编号必须在牌组里。把这些判据写成函数，对语料里的每份计划逐条判定。

B3 回归样例。以下必须全部被 B1 或 B2 捕获，任何一条漏报就是校验缺项：全体生效的料理卡（333011、333012）上写数字 `target`；料理规则 `target` 指向 1404 而 `satied` 条件查的是 `self.active`；`target` 写成 `"$self.active.defId"` 这类引用；`skill_def_id` 不属于本方牌组；`card_def_id` 不在牌组；`damage_min` 大于该技能任何情况的伤害。

B4 待确认项。料理规则写了数字 `target`（指向非出战角色），但条件查的是出战角色的 `satied`。目标角色一旦已食用料理，这张牌就没有候选，规则必然落空；当前校验是否报错需要在 B1 里实测确认，不报就记为问题。

## 排查线三：读数与回算链路

目标是把「引擎给出、规则能约束、记录读不到」的格找出来。

C1 四段检查。对每个动作字段逐段确认：`summarizeAction` 是否写进 `chosen`、`formatChosen` 是否渲染、`chosenEqualsEngine` 是否参与比对、归因消费方是否使用。字段清单可以直接从 proto 的 `Action` 各分支取：`playCard.targetIds`、`useSkill.skillDefinitionId`/`mainDamageTargetId`/`targetIds`、`elementalTuning.removedCardId`/`targetDice`、`switchActive.characterDefinitionId`、`declareEnd`。

C2 缺项判据。引擎会给出、规则会约束、四段里缺任意一段，就是问题。本次修的 `playCard` 目标属于这种情况。

C3 反向记录。`chosen` 里有、但规则无法约束的字段（例如 `previewDamage` 只用于同规则内排序）必须在文档里写明口径，避免把打分当成过滤。

产出：一张字段 × 四段的矩阵，缺项按段归因。

## 排查线四：提示词与数据的一致性

目标是让提示词里的每个名字和每条事实都能被机器核对。

D1 字段面。扫描 `prompts/*.md` 里形如 `self.*`、`opponent.*`、`opp.*`、`dice.*`、`hand.*`、`plan.*` 的行内代码，去掉 `<defId>` 一类占位符后调 `isKnownPlanField` 断言。写成 `prompt-field-drift.test.ts`，提示词里出现未知字段即失败。

D2 事实面。提示词里的硬事实逐条对数据核验，例如「全体生效的料理只有 333011 与 333012」「每个角色每回合最多食用一次料理」「料理是快动作」。能静态核验的写成脚本；不能核验的列成人工核对清单，并写明为什么不能核验。

D3 编号面。提示词里出现的角色编号、技能编号、卡牌编号必须在当前版本数据里存在。版本升级时这一类最容易失效。

## 排查线五：多版本与多模型

E1 版本矩阵。线一与线二在 v4.8.0、v6.6.0、v6.3.0 三个版本的数据上各跑一遍，输出差异表（目标分类、标签、费用、是否快动作）。同一张牌在不同版本行为不同时，计划里的数字编号与目标写法都要按版本核对。

E2 模型矩阵。取三到五个模型，各起草两份计划，用 B2 对每份计划逐条判定死规则，按类别统计份数。这条线会调外部模型，单独记账，与确定性探针分开报告。

E3 采样配置。每家的输出上限从 `.env` 的供应商变量取，不要用 `--max-tokens` 覆盖；思考模式与流式要按模型分别记录，因为两者会改变草稿能否写完整。

## 执行顺序与工作量

先做线一（半天），再做线二（一天），然后线三（半天）、线四（半天）、线五的版本矩阵（半天），最后跑模型矩阵（按模型耗时另计）。每一步结束写一份 `FINDINGS-<线>.md`，只记问题与复现命令。

## 执行纪律

每条问题必须带复现命令与观察到的输出，没有复现的不进结论。先判定归属层再改代码；不能判定归属的记为未分类。修一类问题就加一条回归用例，用例名里写问题编号。确定性探针优先于模型采样，模型采样只用来统计频率，不用来证明存在性。

## 新会话开场指令

把下面这段直接发给新会话：读 `packages/gi-agent/docs/capability-gap-audit-plan.md`，按线一到线五顺序执行；每条产出 `FINDINGS-<线>.md`；先记录问题再改代码；本次已修的三处（playCard 目标读数、combatFood 死规则校验、minimax 输出上限）不要重复排查，只作为回归样例使用。

## 已经确认的回归样例

`playCard` 目标读数缺失（提交 2f66fe3b 修复）；combatFood 卡上写数字 `target` 导致规则永不匹配（同一提交加了校验）；`--oracle nn` 只比卡牌编号（提交 4d519eba）；`.env` 的 minimax 输出上限从未被读取（提交 cd978b8b）。这四条要在回归用例里保留，用来验证排查脚本本身有效。

## 附：可复用的现成入口

`packages/gi-agent/src/runtime/plan-oneshot/validate.ts` 的 `cardHasNoPerTargetCandidates`（静态判无目标卡）、`action-match.ts` 的 `candidateMatchesSpec`、`fields.ts` 的 `isKnownPlanField`、`src/mcts/engine-step.ts` 的 `legalActions`、`evaluation/plan-eval/eval-game.ts` 的 `loadAlignedGameInput`、`cli/evidence-extract.ts` 的 `formatChosen`。这六个入口能覆盖线一到线三的全部探针，不需要另起引擎。
