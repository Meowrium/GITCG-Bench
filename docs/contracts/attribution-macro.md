# 归因管线：计划、声明与宏行动

> 口径契约（L4）：本文件是「归因管线的宏单元/声明↔轨迹对齐/reflect 接入」术语与口径定义的唯一家；入口与索引见 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`。
> 「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用。

- **comboLine / comboLines** — 锚点声明中的连招声明，含 `name/steps[]/diceCost/energyNeeded/requiredCardDefIds/earliestRound`；锚点 schema 允许多步与单步混写，L2 只吃多步（≥2 步）。来源：spec §一 L23；W3S L69；W32 L5/§3.1。
- **锚点断言旁档（`plan:author --anchor` / `<planFile>.anchor-assertions.json` / `AnchorAssertionsV1`）** — 含 `killMath`（斩杀数学断言）/ `comboLines` / `unchecked` / `attempts` / `firstAttemptIssues` / `linkage`；`--repair` 预算内 lint 回注重试，lint 为 warning 不阻断写入文件，预算耗尽但 validate 全过 ⇒ 按现状兜底写入（salvage）。来源：W3S L69；W32 §1/§2。
- **声明折叠（`foldMacroToTrace` / `matchMacroSteps`）** — 把 comboLine 的 steps（defId/机械身份/文本）按顺序贪心对齐到真实轨迹决策点序列；输出匹配落点 `entry@ordinal/round`。来源：W3S L49-51；W32 §3.1/§8。
- **宏单元（macro unit / `MacroUnitV1`）** — 由 comboLine 声明折叠到真实轨迹得到的行动跨度单元（≤20，超出报错）；声明来源 `declared_by = comboLine | window_synergy | manual`。来源：W3S L57；W32 §3.1；types.ts:410-436。
- **宏跨度（`trace_span`）/ 过宽（loose）** — 产出 `[from_entry_index, to_entry_index]` 跨度、匹配步数、`trace_steps`、`complete` 标志；贪心子序列匹配允许跳过其它决策点 ⇒ 声明步可摊到远超步数的跨度上（过宽），默认 `--max-span-steps 12` 只标不丢（读数照报 + warning 逐条）；宏的 ΔΦ 从第一步结算前量到最后一步结算后（L2 报告中 `units[].delta_phi` 恒 null——预算独立，不伪造成 0）。来源：spec §三 L120；W3S L50-57；W32 §3.1/§5；types.ts:426-435。
- **单步不构成宏（≥2 步判据）/ `declaration_mix` / `skipped_declarations`** — `foldMacroToTrace` 的结构判据；单步声明在 L2 结构上不可成宏；消费侧必须经 declaration_mix / skipped_declarations 显式报告声明来源构成与丢弃数，而非静默丢弃。来源：W32 §3.1/§4/§5。
- **截断 Shapley（`truncatedShapleyPlan` / `truncatedShapleyFromValues` / φ）** — 单元 ≤20、置换采样（mulberry32 确定性，P=4）、两段式（先出需评估联盟集合，再由调用方跑 rollout 填值）的 Shapley 近似；φ = 逐宏单元分配的贡献值。来源：spec §三 L121；W3S L53-56；W32 §3.2；types.ts:448-455。
- **效率公理（efficiency axiom / `efficiency_check`）** — 每条采样置换 Σ 边际贡献 ≡ v(N) − v(∅)；跨层经「宏内之和 = 宏的 ΔΦ」闭合；`efficiencyCheck.gap = Σφ − (v(N) − v(∅))` 落报告。来源：spec §一 L29；W3S L55；W32 §3.2/§5；types.ts:456-461。
- **`--extra-combo-lines` / `manual:` 前缀** — 装载手工补充宏的 CLI；一律 `declared_by="manual"`、`macro_id` 前缀 `manual:`；手工宏与 LLM comboLines 分开记账。来源：W32 §2/§4。
- **声明↔轨迹对齐（脱节）/ 声明侧 / 轨迹侧** — 声明侧 = 锚点 comboLines 断言构成的旁档：赛前由 LLM 写下的策略分析，声明「将在哪些决策点执行哪些行动」，未经实跑验证；轨迹侧 = plan:batch 实跑产出的 window-slices / plan_trace 决策点序列，即策略的实际执行面；对齐（脱节）= 声明侧与轨迹侧逐点比对的一致程度——既有实测显示锚点 comboLines 与主计划实跑行为对齐度极低。来源：W32 结论/§5/§9；W3S L61-74；todo W3.2。
- **log-π 分解（log 空间链式分解，spec §2.3）** — `P(链完成|s) = Π_i π_i`，log 空间可加：第 i 步链贡献 = Δlog π_i × V_payoff；每 π_i 用「从第 i−1 步完成态出发、K 局同种子配对 rollout」独立估计，成本 O(k·K) 线性；π_i 近 0/1 用 add-α（α=0.5）平滑。来源：spec §2.3；types.ts:467/474-475。
- **π_i / `log_p_chain` / `v_payoff` / `bottleneck_step`** — 链层逐步条件完成概率、链对数概率分解值（Σ log π_i）、链完成后的终端势差（爆发回合 ΔΦ）、瓶颈步（necessity × irreplaceability 最高者）。来源：spec §2.3/§4.3；W3S §W3.3；types.ts:483-485。
- **不可约三元组（necessity / irreplaceability / `Sub(c_i)` substitutes）** — `Sub(c_i)` = 同决策点候选中能保持链存活的替代动作集合；`irreplaceability = 1 − |Sub|/|candidates|`；`necessity = 1 − P(链完成 | c_i 被 π_ref 替换)`；完整读数 = 三元组 × V_payoff，不压缩成单标量；严格互补链中 Shapley 的诚实答案是均分 1/k，可区分性只来自替代集合不对称。来源：spec §2.5；W3S §W3.3；types.ts:476-479。
- **milestone 谓词（里程碑谓词 / `milestone_segment`）** — 链完成判定所需、可机械判定的完成条件（如「出战角色能量=3 且手牌含 X」），从 state log 机械判定；现有锚点 schema `steps[]` 只有 defId ⇒ 需一次 schema 扩展（L3 链层前置）。来源：spec §三 L127/§九；W3S §W3.3；W32 §9；types.ts:481。
- **长链识别与报告形态（声明路径 / 发现路径 / 反向追溯）** — 声明路径 = comboLine steps 任意长度 / 意图网 fire 序列；发现路径 = 对高 V_payoff 爆发回合反向追溯（从斩杀事件沿 L0 事件源与状态依赖回溯生成候选链，再用 π_ref 替换检验逐步确认 necessity）；链是跨多局统计确认的对象；报告每步一行 `step | π_i (CI) | necessity | irreplaceability | Δlog P 贡献 | 里程碑段归属`，尾部汇总 log P(链)、V_payoff、瓶颈步，进 reflect 证据包并标注为归因读数。来源：spec §4.2/§4.3。
- **LOCO（leave-one-card-out 留一卡）/ 补位策略（`filler_policy`）/ 槽位粒度 / 里程碑分段** — L4 卡组消融：移除一张卡、按补位策略（中性填充 vs 牌表中位协同卡，spec 开放问题④）填充后比较配对胜率差 = 该卡的卡组级贡献；对照必须是变体 vs 固定对手牌表，镜像下变体同时作用于两侧 ⇒ 恒 null；30 卡槽 ≈ 22 unique defId，建议粒度取槽位并标注 defId 与份数；全卡组联动另按意图网/phases 切 ≤5 段（坡道/铺场/兑现/斩杀/求生），段间宏 Shapley、段内回 L3。来源：spec §三 L132-133/§九；W3S §W3.4；types.ts:488-501。
- **先手优势 / 先后手配对 / protocol v3 口径 / 噪声底探针** — 先手优势要求两个方向（换侧）配对或走 protocol v3（MDE≈15pp、单对 176 局/方向）；L4 检出预算为独立立项规模（量级测算归 todo W3.4）；立项前先跑噪声底探针实测 σ_d 与配对相关性。来源：W3S §W3.4；todo W3.4。

### 4.1 reflect 接入与证据包

- **`plan:reflect` / reflect / 证据包（evidence pack）** — 把机械归因读数注入 LLM 反思证据包的运行时；evidence run 目录是 reflect 读取的每轮证据目录；归因读数用途 = 给 `ruleVerdicts` 提供 justification 素材、`falsifiableClaim` 的机械求值对象。来源：W1.4 标题/§3；spec §七 L240。
- **旁档（sidecar）/ `parseBranchQScanSidecar` / 降级说明（degraded）** — 约定路径下的离线产物 JSON（branch-Q 段从 `<evidence run dir>/branch-q-scan/branch-q-scan.json` 装载）；判别键 `schema_version === "branch_q_scan.v1"`，宽松读取、版本不符抛错；无旁档 ⇒ 段为空串、prompt 逐字节不变；旁档存在但读不出时输出一行英文降级说明，不阻断 reflect。来源：W1 §4；W1.4 §2/§3。
- **`# Branch-Q scan`（注入段）/ portfolio 模式** — 注入 reflect 首轮 user 消息的证据段，位置在 `# Opening probe` 之后、`# Anchor assertion checks` 之前（同形态先例还有 `# Intent mesh`）；portfolio 模式下跳过注入。来源：W1 §4；W1.4 §3。
- **纯注入 / 接入（3 处）/ 连接测试 / 回滚** — 仅 import、初始化代码块、拼接串三处改动，不动 `prompts/*.md` 与 system prompt；`run-plan-reflect-wiring.test.ts` 源码级守卫；回滚 = 撤三处改动、无数据迁移。来源：W1 §0/§4；W1.4 §2/§5。
- **概念位置 / 读数空位（`valueBefore` / `valueAfter` / `valueDelta`）** — `plan:eval --oracle nn` 的局面估值路径（依赖闭源 checkpoint、v6.3.0 词表钉死）已退役，其「逐决策点价值后果」读数空位由 branch-Q（oracle-free）继承；valueDelta 度量「行动的实际后果」，与 branch-Q「实际 vs 备选」位置相同、口径互补；NN 路径的 `isValueCrash`/`valueTau` 崩溃判据对应 branch-Q 的 `verdict=blunder`。来源：W1.4 §1/§4；eff L38；spec §一 L20。
- **GamePlanV1 / GamePlanV2 / `plan:batch` + `batch-config.json`** — one-shot 计划契约版本（V2 含 intent spec 段）；plan:batch 批量对局产轨迹（plan_trace + state log），cfg 含 side0/side1、seedBase、`alternateFirstPlayer`（交替先手）、concurrency、`traceSignatures=lean`（精简 trace 签名，影响可度量性）、gameVersion。来源：W3S L70/§W3.3；W32 §2。
- **runtime-plans 会话产物（digest / fragment / feedback 三件套）** — combat-windows 管线的原生输入；本机不存在 ⇒ L1 走含义相同的 state_log 直接切片路径（`source = "state_log_replay"`）。来源：WDR §1.1；W3S L13；types.ts:231-232。
