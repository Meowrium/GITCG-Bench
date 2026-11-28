# plan-oneshot：意图网与 GamePlanV2

> 口径契约（L4）：本文件是「意图网（intent mesh）与 GamePlanV2 intent 层」术语与口径定义的唯一家；入口与索引见 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`。
> 「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用。
### 9.3 意图网与 GamePlanV2

- **intent mesh（意图网）** — 见 attribution-macro.md 的「意图网条」。增量：核心主张 = 策略是**意图图**而非线序规则表（线性计划在概率不配合时整条断裂）；术语上刻意避开「window」（gi-ml 的 `aggregate_candidate` 非 window）。来源：plans/09-15-strategy-mesh-unification L1-8/L90-92。
- **GamePlanV2（intent 层）** — 见 attribution-macro.md 的「GamePlanV1/V2 条」。增量：`intents[]` 顺序**无执行意义**（一切顺序由 `entry_priority`/`edge.priority` 决定）；`entry_when` 空/省略 = 恒真；`horizon{min,max}` 是**闸**不是预算；退化等价不变量（intents 省略/为 [] ⇒ PlanPlayerIO 与 V1 逐步等价）；不自动升版（升版改 planId，破坏归档与 portfolio manifest 断言）。来源：plans/09-15 L105-196。
- **IntentEdgeV2 / success_when·fail_when·interrupt_when / transition_reason** — 声明边含 condition + priority（只有一套 DSL = WhenConditionV1）；三条件逐字继承显式网含义（any-hold、min 闸）；transition_reason 取值封闭（entry / max_actions_reached / interrupt_condition / success_condition / fail_condition / node_when_mismatch / missing_node / …）。来源：plans/09-15 L90-104。
- **意图局部规则（`intent:<id>:global:<p>`）** — 规则可挂在意图下（`add.intentRef`）；portfolio 层前缀不与意图前缀叠加。来源：plans/09-15 L66/L134；ofm §3.2/L101。
- **V2 校验腿 V1–V6（全机检）** — 含边闭合性（每条 `next[].to` ∈ intents[].id）、入口互斥（恒真 entry_when 至多一个）、horizon 域。来源：plans/09-15 L178-195。
- **mesh-skeleton R1–R5（机械骨架推导器）** — 五条静态推导规则：R1 充能坡道（setup→burst）/ R2 附着→反应兑现 / R3 铺场（效果 creates ∩ {summon,support,attachment} ≠ ∅ 的卡 ≥2 张）/ R4 斩杀线 / R5 求生窗（字面治疗 ≥2）；不产 exit-kind 意图；`--strategy-form v2` 时首轮注入 `# Intent mesh skeleton` 段并落 `.mesh-skeleton.json` 旁档。来源：plans/09-15 L305-363；ofm §5.7c。
- **mesh-stats（意图网读数）** — 逐意图行（activations/decisions/actions min-median-max/verdicts s·f·i·cap/局部规则匹配与 thenMiss 三分）/ 逐边行（fires/fireRate——**分母按转移前的活跃意图归属**，源意图从未活跃 = n/a 不报 0 / shadowed(by…) / duplicatePair / undeclared）/ 拓扑行（unreachable/orphan/entry shadowed）+ `unknown` 桶（**条件蕴含不判定，不得读作死边**）；CLI `plan:mesh-stats` 与 reflect `# Intent mesh` 段同一渲染函数、逐字段同源。来源：plans/09-15 L373-430；ofm §5.7d。
- **mesh-claims（falsifiableClaim 四类求值）** — 意图/边/结构/采用四类 claim，结果 hit/miss/no-target/unparsable，落 `patches[].meshClaims` 并回注 statsNote；2026-09-21 起收摘要口径同义词（hits/ruleHits/thenMiss/constraint…），**比较词与 rule 级目标形式仍拒**（无数值界/无求值对象，收了等于伪造可核验性）；zeroIntent 树上 rule 级句子无解 ⇒ 纪律改为「只在语法有指标时写 claim，rule 级预测进 reason 并省略 falsifiableClaim」。来源：plans/09-15 L479-491；ofm §10.28。
- **换轴协议（单元级嫁接，plan-graft）** — reflect 换轴允许单元级嫁接（opening/fallback/rules/phase:<id>，单次 ≤2、本 run 累计 ≤2、不得选已落地候选），嫁接后过 validate + lint + 静态回放并合成 ruleVerdicts，审计落 routeSwitches；弥补 patch 协议曾冻结 opening 的缺失（后有 `revise_opening` 整节替换 op 解冻 opening，归因键 `opening:0`）。来源：plans/09-07-reflect-evidence-gap L95-114；ofm §10.27。
- **旗标链（sets / setsTurn / `chain:turn|game:<name>`）** — F1 序列设施：只在规则被实际选中时置位（对局/回合作用域）；链读数 conversion（读侧总匹配数/max(flagsSet,1)）/ netContribution / inversePairs（then 逐字节相同的 ==true/==false 反读对，1:1 贪心配对）；链级 ruleRef 形态仅作 verdict 注释目标（幻觉进 ruleRefWarnings），patch 目标仍限单条规则。来源：ofm §3.2/L105-106、§5.7b/L293-308。
「来源」列的 `plans/`、`archive/` 简称指向 [records/](../records/) 记录层：按 `2026-<日期>` 前缀与 slug 检索（如 `plans/08-21` → `2026-08-21-*`）。
