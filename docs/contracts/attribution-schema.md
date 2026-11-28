# 归因管线：产物契约（types.ts L0–L4 schema）

> 口径契约（L4）：本文件是「归因管线 L0–L4 产物 schema」术语与口径定义的唯一家；入口与索引见 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`。
> 「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用。

> 总纲：**纯增量新键**——后加入的类型为纯增量、既有键零改动；旧产物缺这些字段 ⇒ 消费侧按「该层未落地」读，**不得当成 0**（逐字节兼容原则）。旧产物默认读取规则：`to_round ⇒ = round`、`segment ⇒ "battle"`、`regret_ci95_method ⇒ root-sum-square`、`intervention ⇒ actual`、`long_sequence_offset ⇒ 0`。来源：types.ts:187-195 及各键注释；W2.2 L10/L53-54/L69。

### L0 主链

- **`PotentialEstimateV1`（Φ 估计契约）** — 键：`state_ref`（`<gameDir>#<entryIndex>`）/ `perspective`（估值视角 0|1）/ `ref_policy`（π_ref 标识）/ `rollouts`（= 种子数 × 每种子局数）/ `paired_seed_set` / `win_rate` / `ci95`。来源：types.ts:19-38。
- **`EventAttributionV1`（L0 事件层产物）** — `by_source` 按 `definition_id` 聚合，`source_kind = skill | card | summon | status | reaction | other`；指标 `damage_dealt`（含护盾吸收与溢出）/ `effective_damage`（扣溢出）/ `healing_done` / `energy_given` / `ko_count`（归零斩杀次数）。来源：types.ts:40-69。
- **`DeltaPhiRecordV1`（逐行动 ΔΦ 记录）** — 键：`schema_version`（恒 `"delta_phi.v1"`）/ `game_id` / `subject` / `from_entry_index` / `to_entry_index`（canResume 条目下标区间）/ `round`（from 点的 round，必填）/ `to_round?` / `segment?` / `action_type` / `action_definition_id` / `delta_phi` / `delta_phi_ci95` / `is_na`。来源：types.ts:71-106。
- **`BranchQCandidateV1`（候选读数）** — 候选在 legal actions 中的下标 + 各定义 id + 结算后局面 Φ（行动方视角）；键：`phi_per_seed?` / `is_actual` / `is_policy_choice` / `policy_rank`（1=首选，未评估为 null）。来源：types.ts:108-132。
- **`BranchQReportV1`（单决策点报告）** — 键：`actor` / `entry_index` / `round` / `rollouts_per_candidate` / `legal_action_count` / `evaluated_count` / `actual_action_index`（无法机械推断为 null）/ `regret` / `regret_ci95_method` / `verdict`。来源：types.ts:134-162。
- **`GameAttributionReportV1`（单局归因报告）** — 键：`phi_initial` / `final_outcome`（1|0|0.5）/ `delta_phi_sum` / `delta_phi_sum_all` / telescoping 三键；含闭合校验。来源：types.ts:164-185。

### L1 窗口层

- **`ForcedStepV1`（强制回放落点；L1/L2/L3 共用）** — 键：`ordinal`（窗口/宏内 0-based 序号，相对切片起点）/ `side` / `identity` / `round`（强制只在同 round 内生效）/ `entry_index`（诊断用，反事实里不保证同下标）；归因读数必须带此诊断。来源：types.ts:197-212。
- **`ForcingSummaryV1`（逐联盟强制落点汇总）** — 键：`applied` / `total`（= K × |T|）/ `misses`（原因直方图）；进 `WindowCoalitionValueV1.forcing`。来源：types.ts:214-222。
- **`WindowSliceV1`（窗口切片，L1 输入）** — 键：`window_id` / `source = "state_log_replay"` / `decisions_in_round`（真决策点总数，可能 > steps.length）/ `steps[]`。来源：types.ts:226-248。
- **`WindowStepV1`（窗口内单步）** — 键：`step_index` / `entry_index` / `actor` / `action_index`（引擎完整 slate 下标 = `PolicyPlayerIO` 的 `candidate_id` 空间）/ `identity` / `matched_entry_index` / `ambiguous_candidates` / `slate_size` / `valid_action_count` / `state_fingerprint` / `long_sequence_offset?`。来源：types.ts:250-278。
- **`WindowSliceSetV1`（L1 输入契约，落 `window-slices.json`）** — 键：`action_resumable_entries` / `decision_points`。来源：types.ts:280-292。
- **`WindowCoalitionValueV1`（单联盟配对估计）** — 键：`steps`（T 的窗口内序号升序，空数组 = v(∅)）/ `v`（强制 T、其余位 π_ref 的 K 局胜率，perspective = 窗口侧）/ `forcing`。来源：types.ts:294-307。
- **`WindowDividendEntryV1`（二阶交互红利读数，|S|=2）** — 键：`dividend` / `dividend_ci95` / `is_na` / `verdict`（synergy | interference | n/a）/ `coalitions`（∅/{i}/{j}/{i,j} 四条联盟值）/ `forcing_complete`（false ⇒ 读数只作参考需外显标注）/ `sign_gate` / `verdict_strict` / `na_reason`（ci_crosses_zero | sign_gate，显著时 null）。来源：types.ts:309-341。
- **`WindowDividendReportV1`（L1 层报告，落 `window-dividend.json`/`.md`）** — 键：`perspective_rule: "actor_view"` / `order: 2` / `intervention`（actual | deviation）/ `guardrails`（口径护栏：n_a_ratio / forcing_hit_rate / seed_batch_size / bootstrap_iterations / timeout_ms，超时 → 平局 0.5 计）/ `totals.forcing_applied` / `forcing_total`。来源：types.ts:352-406。

### L2 宏行动层

- **`MacroUnitV1`（L2 宏单元）** — 键：`macro_id` / `declared_by`（comboLine | window_synergy | manual）/ `label`（声明原文）/ `steps`（声明式：defId/skillType/文本；只有文本时 `identity = null`）/ `trace_span`（无法折叠为 null）/ `delta_phi`；无 comboLines 产物 ⇒ 该层阻塞。来源：types.ts:410-436。
- **`MacroAttributionV1`（L2 层报告）** — 跨宏 + 普通行动的截断 Shapley；键：`decl_source` / `shapley[].value` / `permutations` / `efficiency_check`（`units_total` / `trace_delta_phi_total` / `gap`）。来源：types.ts:438-463。

### L3 链层

- **`ChainAttributionV1`（L3 链层契约）** — 键：`chain_id` / `declared_by`（comboLine | intent_mesh | mined | manual）/ `steps[].pi_i`（add-α 平滑，null = n/a）/ `pi_i_ci95` / `necessity` / `irreplaceability` / `substitutes`（|Sub(c_i)|）/ `milestone_segment` / `log_p_chain` / `v_payoff` / `bottleneck_step`。来源：spec §五；types.ts:465-486。

### L4 牌组层

- **`DeckAttributionV1`（L4 牌组层契约）** — 键：`deck_code` / `loco[]`（`definition_id` / `win_delta` / `ci95` / `filler_policy`）/ `segments[]`（`segment` / `macro_shapley`）。来源：spec §五；types.ts:488-501。
