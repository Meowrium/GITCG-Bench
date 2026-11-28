# 能力差距修复方案（已执行）

性质：本文是修复方案与执行清单。方案已于 2026-10-23 按确认结果执行，结论与读数归 `docs/records/implemented/testing/2026-10-23-capability-gap-audit.md`。范围覆盖该记录列出的问题，并按三条决定调整：全体生效料理不枚举卡号、tencent 暂不使用、CG-L5-10 的旧数据不处理。

执行决定（2026-10-23 确认）：支援牌顶替目标走方案 A；`damage_min` 按方案 C（不做数值上界）；CG-L2-03 只加劝告性 warning；CG-L1-04 本轮只写提示词与统计。

## 一、范围调整

全体生效料理（CG-L4-02）改为机制描述：提示词只说明「全体生效料理属于 `combatFood` 类，其打牌技能没有逐目标 getter，引擎只产出一个 `targets` 为空的候选」，不列卡牌编号。校验器报错文案里的 `e.g. 333011 / 333012` 一并去掉，避免再次与数据脱节。

tencent 暂不使用：CG-L5-08 缩小为「补齐 `.env.example` 里五个在用供应商的上限变量、统一 minimax 拼写」，不再要求补 tencent 分支；本地 `.env` 里 tencent 两行加注释说明暂不使用。

CG-L5-10 不做：33 份旧计划没有声明 `context.gameVersion`，按你的决定不处理，也不进本方案。

进入修复的条目共 18 条（原 19 条减 CG-L5-10，CG-L5-08 缩小范围）。另有 CG-L2-03 待定，见第九节；排查复核发现的两处工具问题单列为 T1。

## 二、批次总览

| 批次 | 条目 | 目标 | 主要改动 | 兼容风险 | 估算 |
|---|---|---|---|---|---|
| P0 | CG-L3-01/02/03、CG-L1-03、CG-L3-04 | 技能目标与调和弃牌进入记录与回算 | `chosen` 增 defId 读数、渲染、比对 | 只增键；旧产物按缺键降级 | 1.5 天 |
| P1 | CG-L2-01、L2-02、L2-04、L1-02、L2-05 | 死规则在写计划时被拦住或提示 | `validate.ts` 四条腿 + 一个调用点补数据 | 新增硬判据可能让旧计划转非法，先扫描 | 2.5 天 |
| P2 | CG-L4-01、L4-02 | 提示词与数据一致 | 两处字段名、一处机制描述；重钉提示词 sha | 提示词 sha 必动 | 0.5 天 |
| P3 | CG-L5-06、L5-07 | 采样元数据可追溯 | `sampling` 增输出上限、流式、模型名 | 只增键；不进 planId | 0.5 天 |
| P4 | CG-L1-01、L1-04、L1-05 | 表达面收口 | 支援牌目标值域（二选一）、两处限制写清 | 扩契约需评审 | 0.5–2 天 |
| P5 | CG-L5-08、T1 | 配置与排查脚本 | `.env.example`、分类脚本 | 无 | 0.4 天 |

## 三、P0 读数链路

### CG-L3-03 技能目标写入实体编号且折叠成单值

改法：`src/runtime/plan-oneshot/action-match.ts:1027-1035` 的 useSkill 分支不再把 `mainDamageTargetId ?? targetIds[0]` 写进 `targetDefId`，改为两个新键：`mainTargetDefId`（主伤害目标经 `ctx.defIdByEntityId` 映射后的角色定义编号）与 `targetDefIds`（技能自选目标逐个映射，复用已有的 `characterDefIdsOf`）。`targetDefId` 保留给 `switchActive`，useSkill 分支不再写它。

兼容：`chosen` 只增键；旧 trace 里的 `targetDefId` 是负值实体编号，读取侧按「小于 0 = 旧口径」跳过比对，行为与现在一致。新 trace 的键全部在定义编号域，可与 `then.target` 对账。

### CG-L3-01 技能目标不进决策行

改法：`src/runtime/plan-oneshot/cli/evidence-extract.ts:843` 的 useSkill 行追加目标段：有 `mainTargetDefId` 时渲染 `→<defId>`，有 `targetDefIds` 时渲染 `→a,b`，形态与 playCard 的目标段一致。缺键时输出逐字节不变。

### CG-L3-02 技能目标不参与回算比对

改法：`src/evaluation/plan-eval/eval-game.ts:265-267` 的 useSkill 分支在比较 `skillDefId` 之后，按两侧都有读数时比较 `mainTargetDefId` 与 `targetDefIds` 集合；任一侧缺键时退化为只比技能，保持旧产物口径。引擎侧 `summarizeEngineAction` 增 `mainTargetDefId`（用状态里的角色实体表把 `mainDamageTargetId` 换算成定义编号），`eval-game-nn.ts` 的同名分支同步。

测试：`eval-game.test.ts` 增三例（同技能不同主目标不相等、同目标相等、旧 trace 缺键退化为只比技能）；`action-match.test.ts` 增 `summarizeAction` 的 useSkill 目标键断言；`evidence-extract.test.ts` 增渲染行断言。

### CG-L1-03 只读 `targets` 会漏掉技能目标

改法：与上条同一处实现；`chosen` 的两个新键就是合并后的读数。排查脚本 `candidate-census.ts` 已按 `mainDamageTargetId` 取数，不改。文档：`packages/gi-agent/docs/oracle-free-harness-metrics.md` 的 `chosen` 字段清单补两个键（该文件有冻结上限，改动时用等量替换，不新增段落）。

### CG-L3-04 调和弃牌不参与比对

改法：`eval-game.ts` 的 `summarizeEngineAction` 对 `elementalTuning` 补 `discardDefId`（引擎 `ActionInfo` 的 `card.definition.id` 直接可得）；`chosenEqualsEngine` 在该分支两侧都有 `discardDefId` 时比较它，否则退化为只比动作类型。

测试：`eval-game.test.ts` 增一例「弃第一张 vs 弃第二张不相等」。

## 四、P1 校验缺项

### CG-L2-01 `skill_def_id` 归属不校验

改法：`validate.ts:977-984` 之后复用已有的 `charCtx.vocab.skillOwner`（`validate.ts:186`）：查不到 → 报「不是可出招技能」；`kind === "card"` → 报「useSkill 只接受角色技能」；归属角色不在 `selfChars` → 报「该技能属于牌组外的角色，规则永远不匹配」。无牌表数据时整腿跳过，维持现有「宁漏不误判」口径。三条都是不可自动修复的硬 issue，理由是删掉 `skill_def_id` 会放宽匹配面而不是修复意图。

兼容：语料 381 份计划里这类死规则为 0（线二 B2 计数），启用后不会让现有计划转非法。测试：`matcher-facets.test.ts` 的 B3-4 从预期失败改为正常断言，另加一例牌技能编号。

### CG-L2-02 `damage_min` 无上界

推荐方案 A：加动作适用性硬判据（与 CG-L2-04 同一处），再加经验阈值劝告：`damage_min > 20` 给 warning，`> 100` 给 hard issue。阈值口径 = 抽样 800 份 trace 里 `previewDamage` 的最大值是 19（`chosen.previewDamage`），20 留出余量，100 作为明显不可能的硬上限。warning 不阻断校验，CLI 会打印。

备选方案 B：把 `src/runtime/policy/declare-end-constraints.ts:77` 的基础伤害表抽到共享模块，按技能归属角色的技能类型算 `base × 3 + 5` 作劝告上界。覆盖面只有表里的 67 个角色，缺角色时跳过，精度高但覆盖不全。

备选方案 C：不做静态上界，改在 reflect 侧用已有的 `thenMissPreviewFiltered` 读数提示，并在提示词写明「`damage_min` 过大会让规则永久零匹配」。

测试：B3-6 从预期失败改为「有 warning / 或 hard」断言；另加一例 `damage_min` 写在 `elementalTuning` 上被硬拒。

### CG-L2-04 `kills` 动作适用性不校验

改法：`validate.ts:1077-1090` 一处同时处理两个键：`kills === true` 与 `damage_min !== undefined` 只允许 `useSkill` 与 `playCard`，其余 `action_case` 报硬 issue。文案点明「该动作不产生伤害预览，过滤恒不满足」。

测试：`regression-cases.ts` 的 `elementalTuning + kills` 从 `ok=true` 改为报错；`matcher-facets.test.ts` 增两例。

### CG-L1-02 装备、天赋、料理的可写 target 比静态分类窄

改法（只做可静态判定的部分）：给 `PlanVocab` 增加 `characters`（来自 `data.characters`，`validate.ts:190` 的 `buildPlanVocab` 一处）；在数字 `target` 校验腿（`validate.ts:985-996`）之后加武器类型腿：`playCard` 且 `card_def_id` 带 `weapon` 标签时，取卡牌上的武器类型标签（`sword` / `claymore` / `pole` / `bow` / `catalyst`），要求目标角色的标签含同类型；目标角色查不到时交给现有「不在牌组」的判据。天赋只指向特定角色、料理排除已饱腹角色这两类需要真实状态或天赋归属信息，本轮不做，写进代码注释说明原因。

兼容：先扩 `dead-rule-scan.ts` 的判据，对语料 381 份计划统计这条腿会新增多少失败；为 0 再改成硬 issue，否则先 warning 一个版本。

测试：`matcher-facets.test.ts` 增两例（311303 指向非大剑角色失败、指向 1507 通过）。

### CG-L2-05 消融入口不传牌表

改法：`src/runtime/plan-oneshot/cli/run-plan-ablate.ts:997` 的调用补 `data`。同一个函数上游已有 `const data = getData(planVersion)`（`:847`），直接传入即可。对照调用点 `run-plan-validate.ts:150`、`batch-runner.ts:596`、`portfolio.ts:140` 都是这个写法。

测试：无 CLI 级用例，补一条源码级断言或在该文件已有的测试里覆盖（若没有，记入 PR 说明）。

## 五、P2 提示词

### CG-L4-01 未知字段 `self.active.health`

改法：`src/runtime/plan-oneshot/prompts/plan-schema-spec.md:18` 与 `harness-patch-reflect.md:91` 的 `.health` 改为 `.hp`。改后必须重钉 `src/runtime/plan-oneshot/cli/plan-prompts.test.ts` 的 14 条 sha16 参照值（该文件头注记录了历次重钉的做法）。

### CG-L4-02 全体生效料理改为机制描述

改法：`plan-schema-spec.md:25` 的 `(the combatFood class: Tandoori Roast Chicken 333011, Butter Crab 333012)` 改为只说明类与机制：`the whole-team foods (the combatFood class) — their play skill has no per-target getter, so the engine yields exactly one candidate whose targets is empty`。同一句里「单目标料理 333003 / 333010」的例子也改成「有逐目标 getter 的牌」而不再列号，避免下一张新料理再让这句话过期。`validate.ts:1020` 的报错文案与 `:905`、`:1011` 的注释去掉具体卡号，改成「combatFood 类」。

提示词改动同样要重钉 14 条 sha；`oracle-free-harness-metrics.md:93` 的同类表述用等量替换去掉「只有 333011/333012」的断言。

## 六、P3 采样元数据

### CG-L5-06 输出上限不写产物、CG-L5-07 流式与思考档不记录

改法：`game-plan-v1.ts:449` 的 `sampling` 类型增四个可选键：`maxTokens`（本次实际生效值）、`maxTokensSource`（`cli` / `env` / `fallback`）、`model`（实际模型名）、`stream`（布尔）。`cli/llm.ts:86` 的 `resolveMaxTokens` 改为同时返回取值来源（新增 `resolveMaxTokensDetail`，旧函数保留给现有调用点或一并改造三个调用点）；`run-plan-author.ts:343/381` 与 `run-plan-reflect.ts:459` 把结果传给写 `sampling` 的位置（`run-plan-author.ts:741`、`run-plan-reflect.ts:605`）。

兼容：`sampling` 不进 `computePlanId`（`validate.ts` 头注 H12），加键不改 planId；旧产物缺键按未知处理。

测试：`resolveMaxTokensDetail` 的单测（CLI 优先、env 其次、fallback 最后三种来源）；一份 CLI 产物的 `sampling` 断言。

## 七、P4 表达面

### CG-L1-01 支援牌顶替目标无法指定（两个方案，需你选）

方案 A（扩契约）：把 `then.target` 的数字值域扩到支援牌定义编号。改动四处：`buildPlanVocab` 增加支援实体索引；`validate.ts` 对 support 牌的数字 target 只接受支援定义编号（角色编号报「支援牌要指定的是被顶替的支援」），并让 `cardHasNoPerTargetCandidates` 对 support 牌跳过；`plan-player-io.ts:2721-2724` 的 `defIdByEntityId` 加入双方支援实体；提示词与 `game-plan-v1.ts:281-286` 的字段注释同步。校验文案里「hits all your characters at once」的错误表述一并改掉。

方案 A 的风险：`then.target` 的契约从「角色定义编号」扩成「角色或支援定义编号」，需要同步文档与提示词；同名支援多张时按定义编号匹配会匹配到任意一张，这是可接受的口径。测试：support→support 通过、support→角色失败、匹配器能选中顶替候选。

方案 B（不改契约）：只改校验文案与提示词，说明「支援牌要弃哪张由引擎在支援区满时决定，计划语言无法指定」。一天内可完成，但这格能力差距保留。

推荐 A：引擎已经把这个选择交给玩家，B 只是把差距写清楚。若本轮不做 A，建议在提示词里明确写 B 的限制。

### CG-L1-04 打后台对技能匹配不到、CG-L1-05 任意一项相等

本轮不改匹配逻辑。原因：技能的后台伤害只在 preview 里，`matchTarget` 读不到；要表达「波及目标」需要让候选携带 preview 目标并新增 `target_scope` 一类的字段，属于契约扩展，单独提案。本轮只做两件事：提示词写清「`then.target` 对技能只匹配主伤害目标（对手出战），波及后台的伤害无法用 target 表达」；`dead-rule-scan.ts` 增一条统计（技能规则写 `opponent.benched` 的份数），给后续提案留读数。

## 八、P5 配置与排查脚本

### CG-L5-08 供应商上限变量

改法：`.env.example` 增五组变量与注释：`OPENAI_MAX_TOKENS`、`qwen_max_completion_tokens`、`mimo_max_completion_tokens`、`glm_max_tokens`、`deepseek_max_tokens`、`minimax_max_tokens`（与 `llm.ts:62-68` 的读取名一致），并注明「tencent 暂不使用：最大输入与输出不足」。本地 `.env` 的 tencent 两行加注释，`mimimax_max_tokens` 改为 `minimax_max_tokens`（代码两种拼写都读，改配置即可）。

### T1 静态分类脚本的两处误判

改法：`scripts/audit/capability-gaps/card-target-census.ts:161` 的隐式 getter 正则补 `nightsoulTechnique`；删除「全体我方角色」类别，把判据只看字面 `@targets` 的做法改为读 `e.targets[0]` 的效果归属，三张牌并入「每个我方角色各一个目标」。重跑后 v6.6.0 的分类变为 234 / 307 / 9 / 0，与最终报告用的修正值一致；报告里「脚本待修」的注记可以删除。

## 九、待定与不做

CG-L2-03（普通料理的数字 target 与 `satied` 条件角色不一致）：推荐不加硬判据，因为这条规则在目标角色未饱腹时仍能匹配，不是恒零匹配的死规则；可加一条劝告性 warning，文案写「`then.target` 指向 1404，但 `when` 检查的是出战角色」。加不加由你定。

CG-L5-10：不做。tencent：不做代码分支，只写注释。

## 十、执行顺序、验证与回滚

顺序：P2 → P0 → P1 → P3 → P5 → P4（P4 需要单独批准）。P2 先做是因为它不碰匹配与校验，改完作者就不再写错字段与死 target；P0 只增键，风险次低；P1 会新增硬判据，先跑语料扫描确认新增失败数为 0 或可接受。

每个批次独立提交，提交前跑：`pnpm exec vitest run`（全包）、`pnpm check`、`pnpm docs:check`。P1 的硬判据启用前，用 381 份语料跑一遍 `plan:validate` 对照，记录新增非法的计划与规则；若新增失败集中在少数旧产物，改为 warning 一个版本再升级。回滚以批次为单位，P0 的键只增不减，回滚只需撤掉写入与比对代码，旧产物不受影响。

## 十一、执行选择（已确认）

| 编号 | 选择 | 选项 | 推荐 |
|---|---|---|---|
| 1 | 支援牌顶替目标 | A 扩 `then.target` 到支援定义编号（1.5–2 天）/ B 只改文案与提示词（0.3 天） | A |
| 2 | `damage_min` 上界 | A 经验阈值 + 动作适用性（0.5 天）/ B 基础伤害表绑定（1 天）/ C 不做静态、靠 reflect 读数与提示词 | A |
| 3 | CG-L2-03 料理目标一致性 | 不加判据 / 加劝告性 warning | 加 warning |
| 4 | CG-L1-04 打后台 | 本轮只写提示词与统计（推荐）/ 等 preview 目标面扩展一并做 | 只写限制 |

确认后按第十节的顺序执行；P4 的选择会改变 P4 的工时与契约范围，其余条目不受影响。
