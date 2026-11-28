# Agent Note: 能力差距排查：引擎、卡牌数据与 LLM 管线

Status: implemented —— 19 条问题已处置：代码修复 13 条、提示词 3 条、配置 1 条、按决定不处理 1 条（CG-L5-10）、留待设计提案 1 条（CG-L1-05）；CG-L2-03 加劝告性 warning；排查脚本的分类误判一并修正

## Problem

按 `packages/gi-agent/docs/capability-gap-audit-plan.md` 执行排查，回答三个问题：哪些玩家选择项引擎有、计划语言写不出；哪些规则写得出来、却永远匹配不到候选且校验不报；哪些决策依据引擎已经给出、决策记录里却读不到。范围是本仓当前工作树，数据版本 v6.6.0，语料为 `packages/gi-agent/output/plan-oneshot` 下的对局日志与计划文件。

排查轮次只记录问题、不改代码：修一条问题需要单独评审，和排查混在一起就无法判断探针是否先失败。修复另按 `packages/gi-agent/docs/capability-gap-remediation-plan.md` 执行，分批提交。每条结论都带可重跑命令和观察输出；跑不出来的记为未测，并写明缺哪一步。

## 方法与语料

五条线各派一个只读子代理并行执行，负责人独立复核关键结论，纠正了线一脚本的一处取数错误（实体编号被当作正数过滤，导致技能目标读数全丢）。每条线在 `packages/gi-agent/output/capability-gap-audit-20261023/` 下留一份 `FINDINGS-lineN.md` 和原始产物；该目录被 git 忽略，结论文本以本篇为准，复现命令可重新生成读数。

语料读数：对局状态日志 4396 局，按日志自己的 `gv` 取数据，分布为 v4.0.0 3456 局、v4.8.0 526 局、v6.6.0 414 局；计划文件 396 份（`plan.side{0,1}.json` 369 份、单跑 `plan.N.json` 27 份），运行目录 303 个，`portfolio.side0.json` 216 份；去重后 381 份计划、18666 条规则。计划里 33 份没有声明 `context.gameVersion`。另用引擎 baseline 自对弈生成 17 局 v6.3.0 状态日志（不调外部模型），放在 `packages/gi-agent/output/capability-gap-audit-20261023/line1/v630/`，补上语料缺少的版本。

判定口径：归属层取方案里的七个值（表达面、数据目标面、校验缺项、读数链路、提示词、模型、引擎、未分类）。同一问题在两处独立复现时只记一条，证据取更靠源码的那一处。证据不使用仓库外资料，只用源码位置（`文件:行`）与可重跑命令。

## 结论摘要

确认 19 条问题，另有 1 条待定、5 项未测或抽样不足。按归属层：校验缺项 5 条、读数链路 7 条、表达面 3 条、提示词 2 条、数据目标面 1 条、模型 1 条。

先修的三条按影响排序。第一，技能目标的读数落在实体编号域，而且不渲染、不参与回算比对：抽样 459 份决策记录里 6208 条 useSkill 决策中 5826 条带目标读数，全部是负的实体编号，渲染与比对两段都读不到它，占抽样决策的 28%。第二，校验器缺三条能把规则判死的硬判据（`skill_def_id` 归属、`damage_min` 上界、`kills` 的动作适用性），这类规则会静默通过并永久零匹配。第三，提示词有两处与数据不一致的写法，会把作者引向错误写法。

其余问题按下面的分层逐条列出。版本差异（同一张牌在不同版本行为不同）不是缺陷，单列成表，作为换版本时核对计划的对象。

## 排查线一：玩家选择项清单

静态分类对每个版本的全部手牌（事件牌、装备牌、支援牌）逐张调用打牌技能的 `getTarget(undefined, undefined)`，再用数据源码里的 builder 链把有目标来源的牌细分。下表是复核修正后的分类。分类脚本已补齐 `.nightsoulTechnique` 并把三张事件牌并入每个角色各一个目标；当前脚本输出与本表一致。

| 版本 | 手牌张数 | 无逐目标候选 | 每个我方角色各一个目标 | 指定查询 |
|---|---|---|---|---|
| v6.6.0 | 550 | 234 | 307 | 9 |
| v4.8.0 | 363 | 156 | 201 | 6 |
| v4.0.0 | 229 | 100 | 124 | 5 |

实测枚举从状态日志取 `canResume` 且 `phase === "action"` 的暂停点，调 `legalActions` 后按 `cardDefinitionId` / `skillDefinitionId` 汇总候选目标，实体编号经状态映射回角色定义编号。抽样 2516 局（按日志自己的 `gv` 分 1576 / 526 / 414 局）、5032 个暂停点、69930 个候选动作，`legalActions` 没有抛错。交叉比较 133 张牌里 104 张一致、29 张不一致，不一致全部是支援牌，类型都是「静态判无、实测有」；样本里观察到打牌候选的支援牌共 47 张，另外 18 张只取到空目标候选，按引擎分支它们在支援区满时同样会带目标。另有 1009 张牌只有静态读数、样本里没出现候选。支援区满时引擎给每张现有支援各一个「要离场的支援牌」目标，静态探针看不见。

技能侧读数：6764 个 useSkill 候选里 5948 个带 `mainDamageTargetId`，值全部是负的实体编号，映射后全部指向对手出战角色，指向对手后台与我方角色的各 0 个；只有 7 个候选带 `targets`，全部来自装备技能 3130031，目标是我方召唤物 116031（岩脊）。

### CG-L1-01 支援牌的顶替目标无法用 `then.target` 指定

- 归属层：表达面
- 现象：支援区满时引擎为每张现有支援各给一个候选目标（实体编号），打出后弃置被选中的那张支援。计划语言的 `then.target` 只接受角色定义编号：写支援编号被校验判「not in either deck」，写角色编号被判「no per-target candidates」，所以玩家「弃哪张支援」的选择写不出来。校验文案还把支援牌误述为「its effect hits all your characters at once — the combatFood class」，与事实不符。
- 复现：`pnpm exec gnx output/capability-gap-audit-20261023/line1/_review-scratch/probe-support.ts output/capability-gap-audit-20261023/line1/_review-scratch/files-321020.txt --max=40`；四条构造计划的校验结果见 `line1/review.md` 的 C5 段。
- 观察：同一张 321020 在支援区 1/4 时 `cand=1 empty=1 full=0`，在 4/4 时 `cand=4 empty=0 full=4`；写 target 321024 报两条 issue，写 1602 报一条，不写 target 通过。
- 证据：`packages/core/src/game.ts:1052-1058`（支援区满分支）、`packages/core/src/builder/card.ts:356-366`（弃置原因）、`src/runtime/plan-oneshot/action-match.ts:349-354` 与 `plan-player-io.ts:2721-2724`（`defIdByEntityId` 只映射角色，支援实体永远匹配不到）、`validate.ts:1016-1021`。
- 状态：确认。静态分类的同类差异是读数口径问题，不是数据缺陷。
- 建议：扩 `then.target` 的值域到支援定义编号，并把 support 实体加入 `defIdByEntityId`；或者明确记为表达面差距并改校验文案。只让 `cardHasNoPerTargetCandidates` 对 support 放行，规则会从「被校验拦住」变成「静默零匹配」，更难排查。

### CG-L1-02 装备、天赋与料理牌的可写目标比静态分类窄，写错角色校验不报

- 归属层：校验缺项
- 现象：装备、天赋与料理牌静态分类是「每个我方角色各一个目标」，实测候选只枚举满足牌面条件的角色：武器按类型收窄，天赋只指向天赋角色，料理排除已饱腹角色。311303 狼的末路的候选只有 1104、1507 两个大剑角色；计划里写其它我方角色 defId 时，校验只查该 defId 在不在双方牌组，不报错，规则永久零匹配。
- 复现：`pnpm exec gnx scripts/audit/capability-gaps/candidate-census.ts --kind=card --games=5000 --per-stratum=1000 --max-points-per-game=2`
- 观察：v4.8.0 `311303 狼的末路 cand=92 with=92 empty=0 defIds=[1104,1507]`。
- 证据：`packages/core/src/builder/card.ts:307`（`.weapon()`）、`:536`（`.talent()`）、`:553`（`.food()`）；`src/runtime/plan-oneshot/validate.ts:963` 的数字 target 只校验牌组归属。
- 状态：确认。装备、天赋与料理是语料里最常见的带目标牌，错写角色只能靠 thenMiss 反推。
- 建议：校验侧按数据侧的类型标签、天赋角色或饱腹过滤收窄可写 target 集合；静态分类记录牌面条件，不只写「我方角色」。

### CG-L1-03 useSkill 的目标读数只在 mainDamageTargetId 里

- 归属层：读数链路
- 现象：6764 个 useSkill 候选里只有 7 个带 `targets`，5948 个带 `mainDamageTargetId`；只按 `targets` 汇总的读数会得到「技能没有目标」的错误结论。该字段的值是实体编号（负数），还要经状态实体表映射成定义编号才能与 `then.target` 对账；这 5948 个主目标在 `targetIds` 里出现 0 次。
- 复现：`node -e` 汇总 `output/capability-gap-audit-20261023/line1/candidate-census-skill.json` 的 `byVersionSkills`（命令见线一 FINDINGS 本例）。
- 观察：`TOTAL {"cand":6764,"with":7,"main":5948,"active":5948,"bench":0,"self":0,"unmapped":0,"inIds":0}`。
- 证据：`src/mcts/engine-step.ts:73`；`packages/core/src/base/skill.ts:279`；`packages/core/src/game.ts:127`（实体编号自 −500000 起）。
- 状态：确认。任何按 `targets` 汇总候选目标的读数（本轮线一脚本第一版、以及同类比对脚本）都会漏掉技能目标。

### CG-L1-04 「打对手后台角色」对技能匹配不到候选

- 归属层：表达面
- 现象：5948 个带主伤害目标的技能候选里，`mainDamageTargetId` 全部指向对手出战角色，对手后台与我方角色各 0 个；`matchTarget` 的比较集合是 `[mainDamageTargetId, ...targetIds]`，这 5948 个候选的 `targetIds` 全空（全样本只有 7 个候选带 `targets`），所以 `then.target = "opponent.benched"` 对 useSkill 恒不匹配，给技能写对方后台角色的数字 defId 同样匹配不到，而校验只查 defId 属于双方牌组，不报错。A4 专项另有两项读数：样本里 86 个候选的 preview 实际波及对手后台角色，但这些波及目标不进 `targetIds`，`matchTarget` 看不到；另外 7 个带 `targetIds` 的候选目标是召唤物，而 `defIdByEntityId` 只映射角色，任何 `then.target` 取值都匹配不到。
- 复现：`pnpm exec gnx scripts/audit/capability-gaps/candidate-census.ts --kind=skill --games=5000 --per-stratum=1000 --max-points-per-game=2` 与 `pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts`
- 观察：`useSkill cand=6764 main=5948 oppActive=5948 oppBench=0 self=0`（v6.6.0 另有 7 个候选带 `targets`，来自装备技能 3130031，目标是我方召唤物 116031）。
- 证据：`src/runtime/plan-oneshot/action-match.ts:342`、`:353`（把 `mainDamageTargetId` 拼进待比较编号）、`:470`（useSkill 传入 `mainDamageTargetId`）；`packages/core/src/base/skill.ts:279`（字段定义）。
- 状态：确认（全量样本内；角色技能里只有 17092 自带逐目标候选，本次样本没出现，不改变结论）。
- 建议：表达面区分「主伤害目标」与「波及目标」，否则「打后台」只能靠 `when` 里的场面条件近似。

### CG-L1-05 数字 target 的匹配是「任意一项相等」

- 归属层：表达面
- 现象：`matchTarget` 把 `mainDamageTargetId` 与整份 `targetIds` 拼成数组，只要其中任意一项映射后等于规则里的数字就算匹配。对多段或群攻技能，写「只对某个角色生效」无法与「这次动作波及该角色」区分；单目标技能两者恰好一致。
- 复现：读 `src/runtime/plan-oneshot/action-match.ts:349-354`。
- 观察：`349 if (typeof specTarget !== "number") return false`；`353 const ids = mainTargetId !== undefined ? [mainTargetId, ...targetIds] : targetIds`；`354 return ids.some(...)`。
- 状态：确认（代码行为）。A4 专项读数：样本里多段伤害 164 个、群攻 123 个候选，但波及目标不进 `targetIds`；`targetIds` 非空的只有装备技能 3130031 的 7 个候选，多目标自选目标没有覆盖。

本轮线一脚本第一版把实体编号当正数过滤（`mainEntityId > 0`），技能目标读数全部丢失，由负责人复核实测纠正。复核另纠正了分类脚本的 8 张误分类（5 张记成「读不出」、3 张记成「全体」），原因与修正见本节开头。

## 排查线二：表达面与候选面的交叉表

对 `candidateMatchesSpec` 的硬过滤逐条（`action_case`、`allow_effectless`、`discard` 三条腿、`skill_type`、`skill_def_id`、`target` 数字与字符串、`damage_min`、`kills`、`card_def_id`、`card_tag`、`require_tag`）各写两条用法：一条在真实捕获状态上确认能选中，一条构造为不可能满足。捕获状态来自 `output/plan-oneshot/heuristic-baseline-20260910/deepseek-flash@r2__vs__heuristic/v4.0/0-vs-0/game-0001/game_state_log.json` 的 76 个 action 暂停点。用例固定在 `src/runtime/plan-oneshot/matcher-facets.test.ts`，`pnpm exec vitest run` 通过。

方案要求的六条回归样例里，四条被校验拒绝：333011 数字 target、333011 + target 1404 + `satied` 查 `self.active`、`target` 写成 `"$self.active.defId"`、`card_def_id` 不在牌组；两条漏报，即下面的 CG-L2-01 与 CG-L2-02。

死规则扫描覆盖 369 份 `plan.side{0,1}.json` 与 216 份 portfolio，解析出 381 份唯一计划、18666 条规则，判出 182 条死规则，分布在 104 份计划，全部是「卡牌没有逐目标候选却写了数字 target」。另四类判据（`skill_def_id` 归属、`card_def_id` 在牌组、条件里的角色编号、动作不适用的 preview 过滤）在语料里计数为 0。

### CG-L2-01 skill_def_id 不属于本方牌组时校验不报

- 归属层：校验缺项
- 现象：牌组角色为 1309、1404、1313 的计划里写 `then.skill_def_id = 17032`（纳西妲的技能）仍通过校验；引擎只为当前出战角色的技能产候选，这条规则永远不匹配。
- 复现：`pnpm exec vitest run src/runtime/plan-oneshot/matcher-facets.test.ts -t "B3-4"`
- 观察：`result.ok === true`，`result.issues.length === 0`。
- 证据：`src/runtime/plan-oneshot/validate.ts:977` 只查类型与 `action_case === "useSkill"`；`:186` 的 `PlanVocab.skillOwner` 已建归属索引，但只被 `self.canAfford` 槽位使用。
- 状态：确认。语料里这类死规则 0 条，单条构造规则即可复现。
- 建议：在该分支复用 `skillOwner`，要求归属角色在本方角色表。

### CG-L2-02 damage_min 大于该技能任何情况的伤害时校验不报

- 归属层：校验缺项
- 现象：`{action_case:"useSkill", skill_type:"normal_attack", damage_min:99}` 通过校验，而捕获状态里同类候选的最大 preview 伤害远小于 99，过滤恒不满足。
- 复现：`pnpm exec vitest run src/runtime/plan-oneshot/matcher-facets.test.ts -t "B3-6"`
- 观察：`result.ok === true`，`result.issues.length === 0`；实测最大 preview 伤害小于 99。
- 证据：`src/runtime/plan-oneshot/validate.ts:1081` 只查非负与有限；`src/runtime/plan-oneshot/action-match.ts:481` 是过滤点。
- 状态：确认（校验不报）；语料级伤害上界未测。

### CG-L2-03 普通料理的数字 target 与 `satied` 条件角色不一致时不提示（待定）

- 归属层：校验缺项（待定）
- 现象：`card_def_id=333003`（有逐目标候选的普通料理）、`target=1404`、`when=[self.active.satied == false]` 通过校验。这条规则只在 1404 已饱腹时没有候选，因此不是恒零匹配的死规则；问题是规则检查的角色（出战）与目标角色（1404）不是同一个，作者意图与写法可能不一致。
- 复现：`pnpm exec vitest run src/runtime/plan-oneshot/matcher-facets.test.ts -t "B4"`
- 观察：`result.ok === true`，0 条问题。
- 状态：待定——是否要报取决于仓库是否愿意接受「目标角色与条件角色一致性」的劝告性告警；硬判据会误杀多角色料理规则。

### CG-L2-04 kills: true 写在不会造成伤害的动作上时校验不报

- 归属层：校验缺项
- 现象：`{action_case:"elementalTuning", kills:true}` 通过校验；调和候选的 preview 恒无伤害，`previewKillsOpponent` 恒 false，这条规则永远不匹配。
- 复现：`pnpm exec gnx scripts/audit/capability-gaps/regression-cases.ts`
- 观察：`## B1 kill filter on elementalTuning` 一节输出 `ok=true issues=0 warnings=0`。
- 证据：`src/runtime/plan-oneshot/validate.ts:1077` 只查 boolean；`src/runtime/plan-oneshot/action-match.ts:485` 的过滤点。
- 状态：确认。语料里这类写法 0 条，只由构造规则确认。
- 建议：给 `kills === true` 与 `damage_min` 加动作适用性判断，只允许 `useSkill` 与 `playCard`。

### CG-L2-05 消融入口不传牌表，依赖牌表的判据整批跳过

- 归属层：校验缺项
- 现象：`validateGamePlan` 在 `ctx.data` 未传入时不建词表，实体编号、标签、无逐目标候选三类判据全部跳过；`src/runtime/plan-oneshot/cli/run-plan-ablate.ts:997` 是唯一不传 `data` 的生产调用点（同一文件的其它调用点与 `run-plan-validate.ts:150`、`batch-runner.ts:596`、`portfolio.ts:140` 都传）。消融实验里被消融的计划因此可能带着死规则通过校验。
- 复现：`pnpm exec gnx output/capability-gap-audit-20261023/_lead-validate-probe.ts`
- 观察：同一组用例不传 `data` 时「333011 写数字 target」返回 `ok=true issues=0`；传 `data` 时报 `card 333011 has no per-target candidates ...`。
- 证据：`src/runtime/plan-oneshot/validate.ts:1907`（`ctx.data === undefined` 时 `vocab = null`）；`run-plan-ablate.ts:997`。
- 状态：确认（调用点与跳过行为均实测）。
- 建议：该调用点补传 `data`（按计划声明的版本取数）。

## 排查线三：读数与回算链路

四段定义为：写（`summarizeAction` 是否写进 `chosen`）、渲染（`formatChosen` 是否进决策行）、比对（`chosenEqualsEngine` 是否参与）、消费（其它字段粒度的下游读取）。语料取样 459 份 trace、22148 条 `chosen`。字段 × 四段矩阵见线三 FINDINGS，缺项集中在技能目标与调和弃牌两处。复现：`pnpm exec gnx scripts/audit/capability-gaps/readout-matrix.ts`。

### CG-L3-01 使用技能打的是谁进不了决策行

- 归属层：读数链路
- 现象：`chosen.targetDefId` 写了，但 `formatChosen` 的 useSkill 行只印技能名与 preview 段，digest 与反思证据里看不出打的是哪个角色。
- 观察：抽样 6208 条 useSkill 决策（占 22148 条 `chosen` 的 28.0%）都没有目标渲染。
- 证据：`src/runtime/plan-oneshot/cli/evidence-extract.ts:843`；写入点 `src/runtime/plan-oneshot/action-match.ts:1029`。
- 状态：确认。

### CG-L3-02 使用技能的目标不参与回算比对

- 归属层：读数链路
- 现象：`chosenEqualsEngine` 的 useSkill 分支只比 `skillDefId`，引擎侧摘要也不产目标；同一技能打不同角色被记成同一件事，`chosenRank`、`visitGap`、`isDivergence`、`isBlunder` 四项都受影响。
- 证据：`src/evaluation/plan-eval/eval-game.ts:265`；`src/evaluation/plan-eval/eval-game-nn.ts:170`。
- 状态：确认（缺比对段）；误判频率未测，需要把技能目标换算成定义编号后重算一遍 `chosenIdx`。

### CG-L3-03 使用技能的目标写入只剩一个实体编号

- 归属层：读数链路
- 现象：`summarizeAction` 把 `mainDamageTargetId ?? targetIds[0]` 折叠成一个数写进 `chosen.targetDefId`，值是运行时实体编号（负数），而同一个键在 `switchActive` 分支写的是角色定义编号，`playCard` 分支写的是换算后的定义编号列表——同键不同域。`mainDamageTargetId` 存在时整份 `targetIds` 不写，第二个及以后的目标无法还原。
- 观察：5826/6208 条 useSkill 带 `targetDefId`，全部是负值实体编号，落在角色定义编号域的 0 条。
- 证据：`src/runtime/plan-oneshot/action-match.ts:1029`、`:924`。
- 状态：确认。读数不能跨局比较，也不能与 `then.target` 对账。

### CG-L3-04 调和弃掉哪张牌不参与回算比对

- 归属层：读数链路
- 现象：`chosenEqualsEngine` 把调和当无参数动作，只比 `actionCase`；引擎对每张手牌各出一个调和候选，`chosenIdx` 恒取该拍第一个调和候选。规则写了 `then.discard` 且弃的不是手牌第 1 张时，排序与误判统计记在另一张牌上。
- 观察：抽样 1463 条调和决策，574 条带 `discardDefId`。
- 证据：`src/evaluation/plan-eval/eval-game.ts:288`。
- 状态：确认（缺比对段）；受影响对局数未测。

## 排查线四：提示词与数据的一致性

扫描 34 个提示词文件。字段面：行内代码里的字段引用 415 处、去重 111 个字段名，未知字段 1 个。编号面：角色、技能、卡牌编号引用 116 处、去重 35 个，当前版本失效 0 个；用 `--version=v3.3.0` 抽查报 50 处失效，说明检查确实按版本数据执行。事实面核对三条，两条一致、一条枚举不全。

### CG-L4-01 提示词示例引用不存在的字段 self.active.health

- 归属层：提示词
- 现象：`src/runtime/plan-oneshot/prompts/plan-schema-spec.md:18` 的示例写 `$self.active.health`，字段白名单里生命值叫 `self.active.hp`；`harness-patch-reflect.md:91` 的围栏示例同样一处。照抄该示例的规则会被校验判为未知字段。
- 复现：`pnpm exec vitest run src/runtime/plan-oneshot/prompt-field-drift.test.ts`
- 观察：`plan-schema-spec.md:18 › self.active.health › 未知`；用例以「预期失败」标记固定该行为，套件保持通过。
- 证据：`src/runtime/plan-oneshot/fields.ts:242`；`src/runtime/plan-oneshot/validate.ts:721`。
- 状态：确认。

### CG-L4-02 全体生效料理的枚举漏掉 333013 与 333027

- 归属层：提示词
- 现象：`plan-schema-spec.md:25` 把 `combatFood` 类料理枚举为 333011、333012 两张；当前数据里 333013 炸鱼薯条（v4.3.0 起）与 333027 纵声欢唱（v5.6.0 起）也调用 `.combatFood()`，同样没有逐目标候选。可获取的料理共 24 张，无逐目标候选的 4 张。
- 复现：`pnpm exec gnx scripts/audit/capability-gaps/prompt-fact-check.ts`
- 观察：`fact1 结论：不一致；依据：提示词写 [333011,333012]；数据侧 4 张 [333011,333012,333013,333027]`。
- 证据：`packages/data/src/cards/event/food.ts:249`、`:517`；判据同 `src/runtime/plan-oneshot/validate.ts:920`。
- 状态：确认。校验能拒收这类写法，但提示词会先把作者引向错误写法。

## 排查线五：多版本与多模型

版本矩阵比对 v4.8.0、v6.3.0、v6.6.0 三版全部卡牌：差异 209 张（可获得 110 张、对局内生成物 99 张），其中真正改变行为的 23 张（可获得 16 张）。两套静态分类（线一的 getTarget 探针加源码查询文本、线五的 builder 方法名）在「全体生效」与「指定查询」的边界上口径不同，本篇矩阵采用线一读数，版本差异表只比较同一分类器在三版之间的变化，两者不逐格对比。实测对照覆盖三版：v4.8.0 10 局（1077 个打牌候选）与 v6.6.0 10 局（1337 个）不一致 0；v6.3.0 用引擎 baseline 自对弈生成 17 局（3524 个打牌候选，未调外部模型），观察到 54 张牌、47 张一致、7 张不一致，7 张全部是支援牌的顶替目标。

复现：`pnpm exec gnx scripts/audit/capability-gaps/version-matrix.ts --empirical=10` 与 `pnpm exec gnx scripts/audit/capability-gaps/model-matrix.ts`。

模型矩阵只统计已有语料，没有调外部模型：303 个运行目录、396 份计划、216 份 portfolio；deepseek-flash 325 份、qwen3.8-flash 65 份、glm/mimo/minimax 各 2 份。线二死规则读数对齐 369 份 side 计划：deepseek-flash 在 v4.0.0 下 93/243 份含死规则（168/8968 条规则），qwen3.8-flash 在 v4.0.0 下 5/63 份。

### 版本敏感清单

以下不是缺陷，是同一编号在不同版本行为不同的数据事实，换版本核对计划时逐条对照。

| 卡牌 | 差异 | 计划侧要核对的条目 |
|---|---|---|
| 331502 元素共鸣：迅捷之风 | v4.8.0 要选我方角色，v6.3.0 起无逐目标候选 | 目标写法按版本二选一；v6.3.0 起写数字 target 永久零匹配 |
| 332028 机关铸成之链 | 目标分类翻转，费用 0 → 1 同色 | 同上，骰子预算同步改 |
| 333005 / 333006 / 333007 / 333014 / 333015 | 料理目标集合在 v6.1.0 分界翻转（v4.8.0 满血角色不进候选） | 写死满血角色的规则在 v4.8.0 零匹配 |
| 311106 / 312027 / 312032 / 321004 / 321008 / 321012 / 330006 / 332013 | 费用或存在性跨版本变化 | 骰子预算按版本取数 |
| 311409 勘探钻机 | v6.3.0 起多 `barrier` 标签 | v4.8.0 上按 `barrier` 过滤取不到 |
| 111163 虚境裂隙 | v6.6.0 多 `action` 标签，快动作由是变否 | 对局内生成物，说明快动作属性可随版本翻转 |

### CG-L5-06 输出上限不写入任何产物

- 归属层：读数链路
- 现象：`.env` 的供应商输出上限经 `envMaxTokens` / `resolveMaxTokens` 只用于构造请求，计划的 `sampling` 里没有该键；无法回答一份计划是在多大上限下写的。
- 证据：读取点 `src/runtime/plan-oneshot/cli/llm.ts:58`、`:86`，唯一消费点 `:236`；`sampling` 键表 `src/runtime/plan-oneshot/game-plan-v1.ts:449`；写入点 `run-plan-author.ts:741`、`run-plan-reflect.ts:605` 都不含该键。
- 状态：确认（语料 396 份计划的 `sampling` 均无该键）。

### CG-L5-07 流式与思考档没有按模型分别记录

- 归属层：读数链路
- 现象：`--stream` 只作为调用参数传给客户端，从不写入产物；`--thinking-effort` 写了 `sampling.reasoningEffort`，但 396 份计划里只有 2 份有值。截断类失败无法在产物层面归因。
- 证据：`run-plan-author.ts:345`（解析）、`:657` 等（传调用）；`run-plan-reflect.ts:2182`、`:2720`；写入点只写 `reasoningEffort`。
- 状态：确认。

### CG-L5-08 供应商上限变量与配置文件不一致

- 归属层：模型（采样配置）
- 现象：`.env` 里 tencent 的两个变量是注释状态，`src` 里对 tencent 的引用数为 0；`.env.example` 没有记录任何供应商上限变量；minimax 一侧变量名是拼写错误形式 `mimimax_max_tokens`（代码按兼容分支读取，回归样例状态为已读取）。
- 复现：`grep -rn "tencent" src --include=*.ts | wc -l`（0）；`grep -c "max_tokens" .env.example`（0）。
- 状态：确认（tencent 是否要支持需要产品判断）。

### CG-L5-10 33 份计划没有声明游戏版本

- 归属层：数据目标面
- 现象：396 份计划里 33 份的 `context.gameVersion` 为空，全部来自 2026-09 的两批旧产物。按版本判断目标分类、费用、标签时，这 33 份只能按当前版本兜底，与它们实际回算的版本可能不符。
- 证据：`src/runtime/plan-oneshot/version.ts:33`（未声明即按当前版本）；`run-plan-author.ts:733`。
- 状态：确认。建议统计入口按状态日志的 `gv` 反推版本并标注。

## 五列矩阵

格值：有 / 有（缺 X）/ 无 / 不适用。「计划语言可写」只指 `then` 子句的硬过滤；`when` 里能读的字段不算「可写」。「提示词已说明」只核对了字段名合法性与三条硬事实，逐能力项的讲解完整性未逐条核对。

| 能力项 | 引擎提供 | 计划语言可写 | 决策记录可读 | 校验可判死 | 提示词已说明 |
|---|---|---|---|---|---|
| 卡牌目标 | 有 | 有 | 有（2026-10-22 起；旧产物 27/5816 条带键） | 有（缺装备、天赋、料理的可写范围收窄；缺支援牌目标值域） | 有（料理枚举不全） |
| 技能目标 | 有 | 有 | 无 | 有（缺技能目标集合、`skill_def_id` 归属） | 有（未写「只能打主目标」） |
| 伤害预览 | 有 | 有（缺按目标与按段的约束） | 有 | 无（缺 `damage_min` 上界） | 有 |
| 骰面 | 有 | 不适用（换哪种骰由引擎决定） | 有 | 不适用 | 有 |
| 弃牌 | 有 | 有 | 有 | 有 | 有 |
| 状态附着 | 有 | 有（缺直接施加字段，只能经牌或技能选择） | 有 | 有（依赖牌表数据） | 有 |
| 换人 | 有 | 有 | 有 | 有 | 有 |
| 费用修正 | 有 | 有（缺 `then` 费用上界） | 有 | 不适用 | 有 |

## 未测项与排期

| 项 | 现状 | 补法 | 预估 |
|---|---|---|---|
| v4.8.0 / v6.6.0 抽样深度 | 各 10 局，计划写的是 50 局 | 提高抽样局数，重点看 331502、332028、5 张料理 | 0.5 天 |
| `damage_min` 语料级上界 | 只用一条真实对局证明 99 不可满足 | 按技能逐状态枚举 preview 上界 | 1 天 |
| 引擎侧料理目标过滤 | 数据面一致，引擎侧未核验 | 在真实状态上枚举料理候选 | 0.5 天 |
| `effectless` 参与比对 | 抽样里 0 条 | 等出现 `allow_effectless` 的对局 | 待数据 |
| 模型矩阵新采样 | 只统计已有语料 | 需要外部调用预算，单独记账 | 按模型另计 |

## 回归样例核对

四条已在 2026-10 修复的样例用于验证探针有效，本轮复查结果如下。

| 样例 | 提交 | 本轮读数 |
|---|---|---|
| playCard 目标读数 | 2f66fe3b | 四段齐全：写 `action-match.ts:1038`、渲染 `evidence-extract.ts:881`、比对 `eval-game.ts:272`、消费 `eval-game-nn.ts:178` |
| combatFood 数字 target 校验 | 2f66fe3b | 实测报错；但只在调用方传 `data` 时生效（CG-L2-05） |
| `--oracle nn` 只比卡牌编号 | 4d519eba | playCard 半边已补目标比对；useSkill 半边仍未比（CG-L3-02） |
| `.env` 的 minimax 输出上限 | cd978b8b | 读取链存在，能读到拼写错误形态，回归样例通过 |

## 新增探针与用例

用例两个，放在 `src/runtime/plan-oneshot/`：`matcher-facets.test.ts`（硬过滤逐条的可满足与不可满足用例）与 `prompt-field-drift.test.ts`（提示词字段名白名单）。漏报用例用「预期失败」标记固定当前行为，套件保持通过。

探针脚本在 `packages/gi-agent/scripts/audit/capability-gaps/`，不在 `tsconfig` 的 `include` 内，不影响类型检查。复现入口如下。

```
cd packages/gi-agent
pnpm exec gnx scripts/audit/capability-gaps/card-target-census.ts
pnpm exec gnx scripts/audit/capability-gaps/candidate-census.ts --kind=card --games=5000 --per-stratum=1000 --max-points-per-game=2
pnpm exec gnx scripts/audit/capability-gaps/candidate-census.ts --kind=skill --games=5000 --per-stratum=1000 --max-points-per-game=2
pnpm exec gnx scripts/audit/capability-gaps/cross-compare.ts
pnpm exec gnx scripts/audit/capability-gaps/readout-matrix.ts
pnpm exec gnx scripts/audit/capability-gaps/dead-rule-scan.ts
pnpm exec gnx scripts/audit/capability-gaps/prompt-fact-check.ts
pnpm exec gnx scripts/audit/capability-gaps/prompt-id-check.ts
pnpm exec gnx scripts/audit/capability-gaps/version-matrix.ts --empirical=10
pnpm exec gnx scripts/audit/capability-gaps/model-matrix.ts
pnpm exec vitest run src/runtime/plan-oneshot/matcher-facets.test.ts src/runtime/plan-oneshot/prompt-field-drift.test.ts
```

## Alternatives considered

不用模型采样证明问题存在：模型输出不可复现，只能统计频率；方案本身也要求确定性探针优先。模型矩阵只统计已有语料，不新调外部模型。

不把发现写进 `packages/gi-agent/docs/`：该目录受形状检查与冻结上限管理，且本篇性质是排查记录，按仓库分层归记录层。

不在本轮顺手修问题：修之前要先证明探针能失败；混在一起无法判断测试固定的是修复前还是修复后的行为。已修的四条样例就是按「先失败、再修、再固定」做的。

## Consequences

工作树里新增两个测试文件与一组排查脚本，未改既有源码、提示词与 `package.json`：`prompts/author-system.md` 的未提交修改早于本轮，未触碰。`pnpm check` 在本包报 0 条新错误；既有 16 条错误全部位于 `packages/mcp` 与 `packages/tactic-mcp`，与本次无关。

发现问题后按层修复的顺序建议：先补校验器的三条硬判据（改动小、能立即拦住死规则），再改技能目标的读数域与比对（影响 28% 的决策记录），最后处理提示词与版本化费用表。每修一类，把对应的用例从「预期失败」改成正常断言，并补一条带问题编号的回归用例。
