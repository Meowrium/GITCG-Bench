# 归因管线：度量与统计方法

> 口径契约（L4）：本文件是「归因管线的势函数/ΔΦ/branch-Q/采样预算/配对统计」术语与口径定义的唯一家；入口与索引见 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`。
> 「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用。

### 2.1 势函数与轨迹 ΔΦ

- **Φ(s)（势函数 / potential）** — 从局面 s 出发、由参照策略 π_ref 打满 K 局的经验胜率（同种子配对估计）；π_ref = 当前代 baseline policy（非 NN oracle、非被归因策略本身）。来源：spec §2.1；eff L23；W1 §5.1；types.ts:19-38。
- **ΔΦ（沿轨迹势差 / 过程奖励 r_t）** — `r_t = Φ(s_{t+1}) − Φ(s_t)`；我方行动步取行动结算前/后两局面（不含对手行动与骰子随机性），对手行动与随机事件作 environment 步参与 telescoping。来源：spec §2.2；types.ts:71-106。
- **telescoping（望远镜闭合）** — `Σ r_t = 终局结果 − Φ(s₀)`，终局胜负被完整不重复地分解到每一步；`telescoping_target = final_outcome − Φ(s₀)`，`telescoping_gap = |delta_phi_sum − target|` 应 < 联合 CI。来源：spec §2.2 L51；eff L24；W2.2 §3；types.ts:179-182。
- **`delta_phi_sum` vs `delta_phi_sum_all`** — 前者不含 n/a 步（对闭合有偏，仅作归因覆盖率读数），后者全量求和、数学上恒等于 Φ(last)−Φ(first)（管线完整性 sanity；n/a 排除和会造成假性 gap）。来源：eff L24；types.ts:175-178。
- **轨迹 ΔΦ 与 branch-Q 互补** — ΔΦ 的 Φ 用 baseline 自对局校准，参照策略的系统性失误被"定价"进 Φ（rollout 里会重犯），轨迹在 blunder 点可不动；branch-Q 强制换动作直接暴露差距。来源：eff L60；W1.4 §1 L20-21。
- **subject 三分类（self / opponent / environment）** — self/opponent = 单人行动步（不跨 round、from 点在 action 相位、fromTurn 非 null）；environment = ①跨 round 边界 ②开局相位区间 ③非决策点区间。来源：W2.2 §5；types.ts:76-84。备注：与旧口径产物分布不可比（旧口径把骰子/抽牌折进相邻行动桶）。
- **`classifySubject` / `ClassifySubjectInput`** — subject 判定纯函数，对象入参 `{fromTurn, perspective, fromRound, toRound, fromPhase?}`；判据优先级 = round 边界 ⇒ environment > fromTurn===null > 开局相位 > self/opponent。来源：todo W2.1；W2.2 §3 L52。
- **`segment: "opening" | "battle"`** — `DeltaPhiRecordV1` 增量可选键；opening = 首个 action 决策点之前的 initHands/initActives/roll 断点区间；旧产物缺失按 `"battle"` 读。来源：W2.2 §3 L53；types.ts:92-97。
- **OPENING_PHASES / `isOpeningPhase` / `segmentOf` / `crossesRoundBoundary`（开局纯函数族）** — OPENING_PHASES = `initHands|initActives|roll`；支撑开局段与跨轮判据。来源：W2.2 §3 L52。
- **Φ(s₀) 前移（`--include-opening` / `opening_points` / `phi_initial`）** — opt-in 开关（默认 off），把 Φ(s₀) 从首个决策点前移到开局前状态 entry#0（相位函数尚未执行 ⇒ 真正的 s₀）；开局段一律 environment + `segment:"opening"`，成本 +3×K；开局三断点 initHands/initActives/roll 全部可续打。来源：todo W2.2；W2.2 §1-§3；types.ts:172。

### 2.2 branch-Q 决策点度量

- **branch-Q** — 基于逐候选 Φ 估计的决策点归因方法（无 NN 的 blunder/brilliance 度量）；单位读物是 regret 与 verdict；跨断点可比但须同一 `--seed-set`。来源：eff L48-61；W0 §6；W1 全文；CUTOFF L29。
- **regret / 下界（LOWER BOUND）** — `max Q − Q(actual)`（已评估候选集内最优减实际）；actual 未知为 null；候选被 `--max-candidates` 截断时 blunder 行标 `candidates_truncated=true`，真实 regret 只会更大（下界口径）。来源：W1 §1.1/§5.2；W1.4 §1/§4；eff L86；types.ts:147-150。
- **verdict（best / ok / blunder / unknown）** — `best` = 实际即已评估最优；`ok` = regret CI 跨 0 / 未判为劣；`blunder` = regret CI 下界 > 0（实际选择劣于已评估候选集最优）；`unknown` = 不可判；噪声门槛内的点机器取值落 `ok`/`unknown`，报告渲染为 n/a（机器取值的 `n/a` 只存在于 `WindowDividendEntryV1.verdict`，与本字段分域）。来源：W1 §4/§5.2；types.ts:159-160。备注：blunder ≠ 强度结论。
- **actual（实际行动）/ best (evaluated)（已评估最优）** — 该决策点实际执行的动作 / 已评估候选集内得分最高者。来源：W1 §1.1/§4/§5.2。
- **`declareEnd`（宣布结束）** — 回合结束 =「不作为」参照实现，候选集必须无条件纳入；策略排名不是最优动作上界（baseline 曾把经验最优的 declareEnd 排最后）。来源：W1 §1.1/§5.2；eff L55。
- **锚点 / anchor / 锚点校验（anchorSpec）** — 用与历史同口径（同 K、同 seed-set）重跑指定 entry，比对 regret/Φ 是否逐值复现；规格形如 `--anchor "22:blunder,48:ok"`，由 `parseAnchorSpec` 解析；期望值是自由字符串比对（`ok|best` 表示逐字匹配其一，非枚举校验）。来源：W1 §0/§1.1/§5.1；W0 §6。
- **候选集（candidate set）与候选集优先级（`choosePointCandidates` / 策略排名）** — 参与 Φ 评估的动作集合；优先级 = declareEnd → 实际行动 → 策略排名前列，最多 `--max-candidates`（默认 4）；策略排名是 baseline 给出的排序、非最优动作上界；代码中保留的旧选择器 `chooseEvaluatedIndices` 策略优先、会漏 declareEnd，不再使用。来源：W1 §1.1；W1.4 §1。
- **`actionKey` / `actionKeyOf`** — 动作键 = 类型 + 目标 defId；同动作的骰子变体折叠。来源：W1 §1.1 L21/L67。
- **扫描五道闸与剪枝（Gate A/A′/B/B′/C、`decidePrune`、剪枝账、预算杠杆）** — A：`canResume` + `phase==="action"` + `currentTurn != null` + 合法候选 ≥ `--min-legal`(2)；A′：实际行动可机械推断（默认开）；B：策略前 2 是不同动作（默认开）；B′：策略前 2 `finalScore` 差 ≤ `--score-gap-max`(1.0)（明示为预算杠杆而非科学阈值）；C：实际 ≠ 策略首选 ⇒ 无条件纳入（默认关）。剪枝账按原因统计。来源：W1 §1.1/§5.2/§7.5。
- **`actual-unknown` / 机械推断（step 签名匹配）** — 行动无法机械推断而被剪枝的点，属「不可测」而非「无 blunder」；推断法 = 候选 step 签名 == 下一可恢复 entry 签名，长链/随机插入处会失败。来源：W1 §1.1/§7.1；spec §6.2。
- **`branch-q-scan` / 整局扫描（`BranchQScanV1`）** — 对整局全部决策点枚举+剪枝、只对过闸点跑 Φ 估计的 CLI（`cli/run-branch-q-scan.ts`）；产物 `branch-q-scan.json`（判别键 `schema_version === "branch_q_scan.v1"`）+ `report.md` + `points/entry-<N>.md`。来源：W1 §0/§1.1；W1.4 §2。
- **seed-set（`branch-q-v1` / `branch-q-v2`）** — 两套种子集；单点 CLI 默认 v1，扫描 CLI 默认 v2，历史两点用 v2；种子集不同 ⇒ 数值不可比。来源：W0 §6；W1 L10-11/§7.3。

### 2.3 采样预算：K 与自适应

- **K（rollouts / 每候选 rollout 数）** — 每个候选/联盟值的配对局数档位；现行档位：L1 主批 K=16、L2 用 K=8。来源：spec §6.1；W1 §1.1；WDR 口径护栏；W32 §3.2。
- **自适应 K（adaptive K / `estimatePotentialAdaptive`）** — K 从 `minRollouts`（默认 16）起步，半宽 > τ 则加倍（16→32→64→128，`maxRollouts` 默认 128）；返回 `{estimate, stages, stop_reason, scores}`（stages 逐档记 `rollouts/ci_half_width/newly_run/stopped` 预算审计账）。来源：W1 §2/§5.3；todo W1.2。
- **K 阶梯（`adaptiveLadder`）/ `priorScores` 增量续估 / 零重跑** — 同一点内所有候选共用同一 K 阶梯；逐档只补跑 index ≥ prior.length 的种子（下标 i 恒指同一种子，配对不变量），不重跑已有种子；自适应终值与固定 K 一次估计逐字段相同。来源：W1 §1.1/§2。
- **`decideDeepen` / `shouldDeepen`（停止判据）/ `stop_reason`** —「只在判词未定时继续买样本」：`k ≥ kMax` ∨ regret 不可得 ∨ regret ≤ 0 ∨ 半宽 ≤ τ ∨ CI 下界 > 0 ⇒ 停，否则加深。`stop_reason` 同名两义，分域：自适应 Φ 估计 `AdaptivePotentialEstimate.stop_reason` = `tau-met` / `max-rollouts`（potential.ts:561-562）；逐点加深判据 `DeepenDecision.reason` = `deepen` / `k-max-reached` / `no-regret` / `regret-nonpositive` / `ci-within-tau` / `verdict-determined`（branch-q-scan.ts:111-120，落扫描旁档 `stop_reason` 时仅 `deepens=false` 有值）。来源：W1 §1.1/§2/§5.3。
- **提前收敛点 / 难收敛点** — 提前收敛点 = 全胜（K=16 即停）；难收敛点 = batch 两极分化（需加深至 max-rollouts）。来源：W1 §2/§5.3；eff §摆动定位 L32。

### 2.4 置信区间与配对统计

- **固定配对（同种子配对）** — 同种子集用于所有待比较估计；同下标配对是整套差分归因的方差控制根基。来源：eff L23；spec §6.1。
- **配对种子集（`paired_seed_set`）** — 同一种子集用于所有待比较局面 ⇒ 同下标即同一配对种子，可直接逐种子作差；现行种子集 `w3-window-v1`（主批）、`w3-window-dev-v1`（偏离 demo）。来源：types.ts:30-31/118-125；W1 §3；WDR 口径护栏 L23。
- **`ci95`（seed-batch bootstrap）/ 半宽（`ci_half_width`）** — 种子批（每批 16 种子）bootstrap 95% 置信区间；`phi_per_seed` 缺失时回落 root-sum-square；半宽用作 τ 停止判据（K=32 时单步差分半宽 ±13–20pp）。来源：spec §6.2；types.ts:32-34（`ci95`）；potential.ts:547（`ci_half_width`）；W1 §2/§3；eff L35。
- **配对差分 CI（`pairedDiffCi95` / 逐种子差分 `d_i`）** — 同 `paired_seed_set` 同下标两侧逐种子差分（branch-Q：`d_i = best_i − actual_i`，默认 2000 次；L1：四联盟值逐种子相减，1000 次）做百分位 bootstrap，返回差分均值区间（可不对称）；宽度为 RSS 的 19%–57%（2–5× 更紧）。来源：W1 §0/§3；W1.4 §1；WDR §1.5。
- **RSS（root-sum-square，旧 CI 口径）** — 两侧半宽平方和开方的保守上界；无逐种子序列时回落使用（向后兼容）；fixture 中配对从不比 RSS 宽。来源：W1 §3；eff L40/L51。
- **`regretCi95` / `regret_ci95_method`** — regret 的 CI 估计函数（`{paired}` 选项）与报告口径标注字段（`paired-bootstrap` / `root-sum-square`；旧产物缺失按 RSS 读）。来源：W1 §0/§3；types.ts:151-158。
- **`phi_per_seed`** — `BranchQCandidateV1` 增量可选键，落档逐种子得分（长度 = `phi.rollouts`），供配对差分 bootstrap。来源：W1 §0/§3；types.ts:118-125。
- **噪声门槛 / τ（tau）/ n/a 判据（`is_na`）** — 判定分辨率阈值（默认 5pp）；`|估计量| < CI 半宽 ⇒ n/a`；n/a 代表落在当前口径与 K 的噪声内，不等于「无交互/交互弱」；spec §6.2「宁可漏报不可错归因」；L2 的子噪声（sub-noise）= φ 逐种子配对差分 CI 跨 0 的判定理由，同样标 n/a。来源：spec §6.2；W1 §2/§3；types.ts:104-105/316-317；W32 §3.2；todo L10。
- **fixture 覆盖率与已知边界（`commonVar` / δ / 名义 0.95）** — 用已知差分分布合成数据（R=400 重复）检验 CI 覆盖率与宽度，真值 `E[best−actual] = (1−commonVar)·δ`；已知边界 = K 很小（≈8）且差分极端偏斜时百分位 bootstrap 偏粗（甚至比 RSS 宽），扫描默认 K≥16 且 decideDeepen 会加深。来源：W1 §3(b)/§3 L149-150。
- **σ_d（逐种子差分标准差）/ MDE 公式 / 分辨率标定** — 有效扰动子集上估计的效应分辨率；`MDE = (z₀.₉₇₅+z₀.₈)·σ_d/√K`（80% 功效、双侧 0.05）；标定：检出 10pp 需 K≈281/联盟值、5pp 需 ≈1124。来源：WDR §3/§6；W3S L39-40。备注：⚠️ 两处 σ_d 口径不一致（59.8pp vs 0.45），分属有效扰动子集与噪声底探针，不可混用。
- **精确符号一致性闸（符号闸 / `sign_gate`）/ 零宽 CI 退化** — 同向非零种子数 p<0.05 且 ≥6；防御「K 个种子给出同一 dividend ⇒ 零宽 CI ⇒ 误判显著」的退化。来源：WDR §1.5；types.ts:324-333。
- **严格判定（`verdict_strict`）vs CI-only 对照** — 严格判定 = CI 排除 0 且符号闸过；报告同时给 CI-only 判定作对照；推荐消费侧优先读 `verdict_strict`。来源：WDR §1.5；types.ts:334-338。
- **镜像反对称检验 / mirror sanity** — 镜像局（同种子双方互换）作零偏 sanity：Σ 归因应反对称；本口径下「同一 rollout 双视角互补」是恒等式而非检验（真正的侧别互换需引擎级 mirror replay）。来源：spec §6.2 L224；WDR §7。
- **分辨率瓶颈（逐行动 ΔΦ）** — 单行动真实效应通常 1–5pp 而 K=32 半宽 ±13–20pp ⇒ 逐行动 ΔΦ 多数步判 n/a；改进路径 = branch-Q 粒度（候选间差 10–30pp）> 自适应 K > 配对差分 CI。来源：eff L34-40。
