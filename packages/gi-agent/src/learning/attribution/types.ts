// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * Attribution pipeline — shared contracts (v1 draft).
 *
 * 设计来源：packages/gitcg-theory/gi-tcg/framework/action-attribution-spec.md
 *
 * 本目录是独立新管线（learning/attribution/）：
 * - 只 import 已有组件，不修改任何已有文件；
 * - 运行方式：`pnpm exec gnx src/learning/attribution/cli/<script>.ts`
 *   （不往 package.json 加 script 条目）。
 */

/** Φ 估计（势函数）：从某局面出发、参照策略 π_ref 打满 K 局的胜率估计 */
export interface PotentialEstimateV1 {
  schema_version: "potential.v1"
  /** 局面引用：`<gameDir>#<entryIndex>` */
  state_ref: string
  /** 估值视角：胜率为该 side 的胜率 */
  perspective: 0 | 1
  /** π_ref 标识（如 "baseline-policy"） */
  ref_policy: string
  /** 总 rollout 数（= 种子数 × 每种子局数） */
  rollouts: number
  /** 配对种子集标识（同一种子集用于所有待比较局面） */
  paired_seed_set: string
  win_rate: number
  /** seed-batch bootstrap 95% CI */
  ci95: [number, number]
  wins: number
  losses: number
  draws: number
}

/** L0 事件层：单局内按事件源的机械贡献聚合 */
export interface EventAttributionV1 {
  schema_version: "event_attr.v1"
  game_id: string
  side: 0 | 1
  /** 按来源 definition id 聚合（技能/卡牌/召唤物/状态等） */
  by_source: Array<{
    definition_id: number
    /** 来源类别：skill / card / summon / status / reaction / other */
    source_kind: string
    /** 造成的总伤害（含被护盾吸收与溢出） */
    damage_dealt: number
    /** 有效伤害（扣除对已倒角色的溢出） */
    effective_damage: number
    /** 治疗量 */
    healing_done: number
    /** 充能产出 */
    energy_given: number
    /** 造成角色归零（斩杀）次数 */
    ko_count: number
  }>
  totals: {
    damage_dealt: number
    effective_damage: number
    healing_done: number
    energy_given: number
    ko_count: number
  }
  warnings: string[]
}

/** 逐行动 ΔΦ 记录（沿真实轨迹） */
export interface DeltaPhiRecordV1 {
  schema_version: "delta_phi.v1"
  game_id: string
  /**
   * 该步的归属桶（W2.1 起口径）：
   * - self / opponent = **单人行动步**（from 点的行动方即 state.currentTurn）；
   * - environment = **无单一行动方的区间**：
   *   ① 区间跨 round 边界（骰子/抽牌/回合结算被折进该区间，判据 from.round ≠ to.round）；
   *   ② 开局相位断点（initHands/initActives/roll，见 delta-phi 的 OPENING_PHASES）；
   *   ③ 非决策点（from 点 currentTurn === null）。
   *   注：旧产物（W2.1 前）的 environment 只覆盖 ③，且 ① 被折进相邻行动的 self/opponent。
   */
  subject: "self" | "opponent" | "environment"
  /** 状态日志条目区间：from → to（canResume 条目下标） */
  from_entry_index: number
  to_entry_index: number
  /** 区间起点（from 点）的 round */
  round: number
  /** 区间终点（to 点）的 round（增量可选键；旧产物缺失 ⇒ 按 = round 读） */
  to_round?: number
  /**
   * 区间所属轨迹段（增量可选键；旧产物缺失 ⇒ 按 "battle" 读）：
   * opening = 开局段（首个 action 决策点之前的 initHands/initActives/roll 断点区间），
   * battle = 对局行动段。由 delta-phi 的 segmentOf(from.phase) 机械判定。
   */
  segment?: "opening" | "battle"
  /** 行动描述（可机械推断时）：行动类型 + defId */
  action_type: string | null
  action_definition_id: number | null
  /** ΔΦ（估值视角 = 归因报告的主视角 side） */
  delta_phi: number | null
  delta_phi_ci95: [number, number] | null
  /** |ΔΦ| < CI 半宽 ⇒ n/a */
  is_na: boolean
}

/** branch-Q：单决策点候选行动的 Φ 比较（无 NN 的 blunder/brilliance 度量） */
export interface BranchQCandidateV1 {
  /** 候选在 legal actions 中的下标 */
  action_index: number
  action_type: string
  skill_definition_id: number | null
  card_definition_id: number | null
  character_definition_id: number | null
  /** 该候选结算后局面的 Φ（行动方视角） */
  phi: PotentialEstimateV1
  /**
   * 该候选的**逐种子得分**（长度 = `phi.rollouts`；增量可选键，W1.3）。
   *
   * 同一 `paired_seed_set` 下下标 i 即同一配对种子 ⇒ 与同点其它候选的
   * `phi_per_seed[i]` 可直接相减，供 regret 的配对差分 bootstrap 使用。
   * 旧产物/手工构造缺失 ⇒ 回落 root-sum-square CI。
   */
  phi_per_seed?: number[]
  /** 真实对局中实际选择的行动 */
  is_actual: boolean
  /** baseline 策略的首选 */
  is_policy_choice: boolean
  /** baseline 策略排名（1 = 首选；未评估候选为 null） */
  policy_rank: number | null
}

export interface BranchQReportV1 {
  schema_version: "branch_q.v1"
  game_id: string
  entry_index: number
  round: number
  /** 行动方（Q 的视角） */
  actor: 0 | 1
  ref_policy: string
  paired_seed_set: string
  rollouts_per_candidate: number
  legal_action_count: number
  evaluated_count: number
  candidates: BranchQCandidateV1[]
  /** 实际行动的下标（无法机械推断时 null） */
  actual_action_index: number | null
  /** regret = max(Q) − Q(actual)；actual 未知时为 null */
  regret: number | null
  /**
   * regret 的 95% CI。
   * - `regret_ci95_method = "paired-bootstrap"` ⇒ 逐种子差分 bootstrap（W1.3）；
   * - `"root-sum-square"` ⇒ 旧口径的保守上界（两侧无逐种子序列时）。
   */
  regret_ci95: [number, number] | null
  /** regret CI 的计算口径（增量可选键；旧产物缺失 ⇒ 按 root-sum-square 读） */
  regret_ci95_method?: "paired-bootstrap" | "root-sum-square"
  /** best = 实际即最优｜ok = regret CI 跨 0｜blunder = regret CI 下界 > 0 */
  verdict: "best" | "ok" | "blunder" | "unknown"
  warnings: string[]
}

/** 单局归因报告（telescoping 闭合校验在内） */
export interface GameAttributionReportV1 {
  schema_version: "game_attr.v1"
  game_id: string
  perspective: 0 | 1
  ref_policy: string
  paired_seed_set: string
  rollouts_per_state: number
  phi_initial: PotentialEstimateV1
  final_outcome: 1 | 0 | 0.5
  records: DeltaPhiRecordV1[]
  /** Σ ΔΦ（不含 n/a 步）；注意：该和对闭合有偏（系统性丢弃小幅修正步），仅作归因覆盖度读数 */
  delta_phi_sum: number
  /** Σ ΔΦ（全部步）；数学上恒等于 Φ(last) − Φ(first)，用于管线完整性 sanity */
  delta_phi_sum_all?: number
  /** telescoping 目标值 = final_outcome − Φ(s₀) */
  telescoping_target: number
  /** |delta_phi_sum − telescoping_target|，应 < 联合 CI */
  telescoping_gap: number
  event_attribution: EventAttributionV1 | null
  warnings: string[]
}

// ─────────────────────────────────────────────────────────────────────────────
// 分层归因契约（W3；action-attribution-spec §三 L1–L4 / §五 v1 草案）
//
// 版本注释（2026-09-26，W3 批次）：以下类型为**纯增量**新键——既有键（PotentialEstimateV1 /
// EventAttributionV1 / DeltaPhiRecordV1 / BranchQCandidateV1 / BranchQReportV1 /
// GameAttributionReportV1）零改动；旧产物无这些字段 ⇒ 消费侧按「该层未落地」读，不得当成 0。
// schema_version 各自独立演进（window_slice.v1 / window_dividend.v1 / macro_attr.v1 /
// chain_attr.v1 / deck_attr.v1）。
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 强制回放落点（L1/L2/L3 共用）：把一个「按位置强制执行的行动」在反事实 rollout 里的
 * 目标记下来。归因读数必须带这个诊断——`applied=false` 的联盟值不是该联盟的值。
 */
export interface ForcedStepV1 {
  /** 窗口内/宏内序号（0-based，相对切片起点） */
  ordinal: number
  /** 行动方（= 切片侧） */
  side: 0 | 1
  /** 该行动在原轨迹里的机械描述（`useSkill#13062` / `playCard#333003` / `declareEnd` …） */
  identity: string
  /** 原轨迹行动所在 round（强制只在同 round 内生效，避免跨轮位置漂移） */
  round: number
  /** 原轨迹决策点条目下标（诊断用；反事实里不保证同下标） */
  entry_index: number
}

/** 逐联盟的强制落点汇总（进 `WindowCoalitionValueV1.forcing`） */
export interface ForcingSummaryV1 {
  /** 强制成功应用的 rollout×步 次数 */
  applied: number
  /** 应强制次数 = K × |T| */
  total: number
  /** 未命中原因直方图：not_in_candidates | ambiguous | wrong_round | ordinal_unreached | invalid_candidate */
  misses: Record<string, number>
}

// ── L1 窗口层 ───────────────────────────────────────────────────────────────

/**
 * 窗口切片（L1 输入）：从状态日志重放切出的「一个行动方在同一 round 内的行动序列」。
 *
 * 切片单位与 combat-windows 一致（`window-extractor.ts` 的 `shouldSplitSequence`：
 * 同 round + 同 turn + 未 completed/interrupted）。本机无 runtime-plans 会话产物 ⇒
 * `source = "state_log_replay"`：用 game_state_log 的 canResume 暂停点 + 逐步机械推断
 * 重建同一语义的窗口（口径护栏见报告头）。
 */
export interface WindowSliceV1 {
  schema_version: "window_slice.v1"
  game_id: string
  /** `<game_id>:r<round>:s<side>` */
  window_id: string
  source: "state_log_replay"
  round: number
  side: 0 | 1
  /** 窗口起点决策点条目下标 */
  start_entry_index: number
  steps: WindowStepV1[]
  /** 该方在本 round 内被判定为**真行动决策点**的总数（可能 > steps.length，截断时记 note） */
  decisions_in_round: number
  notes: string[]
}

/** 窗口内单步（= 一个真行动决策点 + 机械推断出的实际行动） */
export interface WindowStepV1 {
  /** 窗口内序号（0-based） */
  step_index: number
  /** 状态日志条目下标 */
  entry_index: number
  actor: 0 | 1
  /** 引擎完整 slate 下标（= PolicyPlayerIO 的 candidate_id 空间） */
  action_index: number
  /** `useSkill#13062` / `playCard#333003` / `tune#311502` / `switch#1403` / `declareEnd` */
  identity: string
  action_type: string
  skill_definition_id: number | null
  card_definition_id: number | null
  character_definition_id: number | null
  /** 实际行动推断命中的后续 entry 下标 */
  matched_entry_index: number
  /** 同指纹候选数（>1 ⇒ 身份不可分辨，强制侧按 identity 匹配时记 ambiguous） */
  ambiguous_candidates: number
  slate_size: number
  valid_action_count: number
  /** 该决策点状态签名（`window-slices.semanticStateFingerprint`） */
  state_fingerprint: string
  /**
   * 增量可选键：本窗口在该 round 该侧序列里的**起点偏移**（`longSequenceMode = "chunk"`
   * 时 > 0 ⇒ 该窗口是后半段兑现段）。旧产物缺失 ⇒ 按 0 读。
   */
  long_sequence_offset?: number
}

/** L1 窗口层的输入契约（切片集合；CLI 落 `window-slices.json`） */
export interface WindowSliceSetV1 {
  schema_version: "window_slice_set.v1"
  generated_at: string
  run_dir: string
  game_id: string
  /** 全部 canResume & phase=action 条目数 */
  action_resumable_entries: number
  /** 其中判定为真行动决策点的条目数 */
  decision_points: number
  windows: WindowSliceV1[]
  warnings: string[]
}

/** 单个联盟 T 的配对估计（L1） */
export interface WindowCoalitionValueV1 {
  /** T 的窗口内序号（升序）；空数组 = 纯 π_ref 参照 v(∅) */
  steps: number[]
  /** v(T)：强制 T、其余位 π_ref 的 K 局胜率（perspective = 窗口侧） */
  phi: PotentialEstimateV1
  /**
   * 该联盟的**逐种子得分**（长度 = `phi.rollouts`；与 W1.3 的 `phi_per_seed` 同口径）。
   * 同一 `paired_seed_set` 下下标 i 即同一配对种子 ⇒ 联盟间可逐种子作差，
   * dividend 的 CI 由**逐种子配对差分** bootstrap 给出（比 root-sum-square 紧）。
   */
  phi_per_seed?: number[]
  forcing: ForcingSummaryV1
}

/** 二阶交互红利读数（|S| = 2） */
export interface WindowDividendEntryV1 {
  /** 参与交互的行动序号（二阶 ⇒ 长度 2） */
  steps: number[]
  /** dividend(S) = Σ_{T⊆S} (−1)^(|S|−|T|) v(T)（**逐种子配对差分**后再 bootstrap） */
  dividend: number
  dividend_ci95: [number, number]
  /** |dividend| < CI 半宽 ⇒ 不可判（spec §6.2「宁可漏报不可错归因」） */
  is_na: boolean
  /** synergy = 正显著；interference = 负显著；n/a = 落在噪声内 */
  verdict: "synergy" | "interference" | "n/a"
  /** 参与的四条联盟值（∅ / {i} / {j} / {i,j}），供报告逐项核对 */
  coalitions: WindowCoalitionValueV1[]
  /** 强制落点是否全部命中（false ⇒ 该读数只能作参考，报告需外显标注） */
  forcing_complete: boolean
  /**
   * 符号一致性检验（增量可选键，W3.1 加固）：逐种子配对差分中与均值同向的比例
   * 是否通过精确单侧符号检验（p<0.05 且非零种子 ≥6）。缺失 ⇒ 按「未做该检验」读。
   */
  sign_gate?: {
    agree: number
    nonzero: number
    p: number
    pass: boolean
  } | null
  /**
   * 严格判读（增量可选键）= CI 排除 0 **且**符号一致性过闸。缺失 ⇒ 按 `verdict` 读。
   * 推荐消费侧优先读该键（spec §6.2「宁可漏报不可错归因」）。
   */
  verdict_strict?: "synergy" | "interference" | "n/a"
  /** n/a 的原因（增量可选键）：ci_crosses_zero | sign_gate；显著时为 null */
  na_reason?: "ci_crosses_zero" | "sign_gate" | null
}

/** 单步读数（非交互；= v({i}) − v(∅)） */
export interface WindowSingleReadingV1 {
  step_index: number
  identity: string
  delta_phi: number
  delta_phi_ci95: [number, number]
  is_na: boolean
}

/** L1 窗口层报告（CLI 落 `window-dividend.json` / `.md`） */
export interface WindowDividendReportV1 {
  schema_version: "window_dividend.v1"
  generated_at: string
  game_id: string
  /** 估值视角：全部窗口按**自己那一侧**的视角读（actor view） */
  perspective_rule: "actor_view"
  ref_policy: string
  paired_seed_set: string
  rollouts_per_value: number
  /** 交互阶数（L1 固定 2） */
  order: 2
  /**
   * 干预方式（增量可选键，W3.1）：
   * - `actual` = 强制原轨迹行动（spec §2.4 字面口径；轨迹由 π_ref 自生成时是**恒为零**）；
   * - `deviation` = 在该位置改用 π_ref 的非原轨迹候选（真偏离，L1 有功效的口径）。
   * 旧产物缺失 ⇒ 按 `actual` 读。
   */
  intervention?: "actual" | "deviation"
  windows: Array<{
    window_id: string
    round: number
    side: 0 | 1
    step_count: number
    included_steps: number[]
    step_identities: string[]
    baseline_phi: PotentialEstimateV1
    singles: WindowSingleReadingV1[]
    pairs: WindowDividendEntryV1[]
    notes: string[]
  }>
  totals: {
    windows: number
    pairs_evaluated: number
    pairs_na: number
    synergy_count: number
    interference_count: number
    coalition_values: number
    rollouts: number
    elapsed_ms: number
    /** 强制落点命中率（全体联盟值汇总） */
    forcing_applied: number
    forcing_total: number
  }
  /** 口径护栏（spec §七）：采样配置 / n/a 占比 / 反事实扰动强度 */
  guardrails: {
    n_a_ratio: number
    forcing_hit_rate: number
    seed_batch_size: number
    bootstrap_iterations: number
    /** 单局 rollout 超时（ms）；超时 → 平局 0.5 计 */
    timeout_ms: number
  }
  warnings: string[]
}

// ── L2 宏行动层 ─────────────────────────────────────────────────────────────

/**
 * L2 宏单元（来自 plan 锚点 `comboLines` 声明 / L1 验证通过的组合 / 人工登记）。
 * 输入契约见 `cli/run-macro-attribution.ts`；无 comboLines 产物 ⇒ 该层阻塞。
 */
export interface MacroUnitV1 {
  macro_id: string
  /** 声明来源：comboLine = plan 锚点祖先声明；window_synergy = L1 红利显著的正向组合；manual */
  declared_by: "comboLine" | "window_synergy" | "manual"
  /** 声明原文（comboLine 的 name/description，或窗口标识） */
  label: string
  /** 宏内步骤（声明式：defId / skillType / 文本），声明产物只有文本时 identity 为 null */
  steps: Array<{
    step_index: number
    identity: string | null
    text: string
  }>
  /** 轨迹落点（把声明折叠到真实轨迹后的步区间；无法折叠 ⇒ null） */
  trace_span: {
    game_id: string
    from_entry_index: number
    to_entry_index: number
    step_count: number
  } | null
  /** 宏的 ΔΦ：第一步结算前量到最后一步结算后 */
  delta_phi: number | null
  delta_phi_ci95: [number, number] | null
}

/** L2 宏行动层报告（跨宏 + 普通行动的截断 Shapley，单元 ≤20） */
export interface MacroAttributionV1 {
  schema_version: "macro_attr.v1"
  generated_at: string
  game_id: string
  perspective: 0 | 1
  ref_policy: string
  paired_seed_set: string
  decl_source: string
  units: MacroUnitV1[]
  shapley: Array<{
    unit_id: string
    /** 截断 Shapley 值（置换采样；单元数 ≤20） */
    value: number
    ci95: [number, number] | null
    /** 采样到的置换数 */
    permutations: number
  }>
  /** 宏内之和 = 宏的 ΔΦ 的闭合读数（spec §一 效率公理） */
  efficiency_check: {
    units_total: number
    trace_delta_phi_total: number | null
    gap: number | null
  }
  warnings: string[]
}

// ── L3 链层（spec §五 ChainAttributionV1 草案 + 落地增量键）─────────────────

/** L3 链层：log-π 分解 + 不可替代性（§2.3 / §2.5） */
export interface ChainAttributionV1 {
  schema_version: "chain_attr.v1"
  chain_id: string
  declared_by: "comboLine" | "intent_mesh" | "mined" | "manual"
  steps: Array<{
    step_index: number
    /** add-α（α=0.5）平滑后的条件完成概率；null = n/a */
    pi_i: number | null
    pi_i_ci95: [number, number] | null
    necessity: number | null
    irreplaceability: number | null
    /** |Sub(c_i)|：同一决策点候选里保持链存活的替代动作数 */
    substitutes: number
    milestone_segment: string | null
  }>
  log_p_chain: number | null
  v_payoff: number | null
  bottleneck_step: number | null
}

// ── L4 牌组层（spec §五 DeckAttributionV1 草案）────────────────────────────

/** L4 牌组层：LOCO（留一卡）+ 里程碑段分解 */
export interface DeckAttributionV1 {
  schema_version: "deck_attr.v1"
  deck_code: string
  loco: Array<{
    definition_id: number
    win_delta: number | null
    ci95: [number, number] | null
    filler_policy: string
  }>
  segments: Array<{ segment: string; macro_shapley: number | null }>
}
