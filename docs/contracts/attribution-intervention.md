# 归因管线：干预与反事实

> 口径契约（L4）：本文件是「归因管线的联盟价值/红利/强制与偏离干预/窗口切片」术语与口径定义的唯一家；入口与索引见 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`。
> 「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用。

### 3.1 联盟价值与红利

- **v(T)（联盟价值，spec §2.4）** — T 中行动按其位置强制执行、其余位置 π_ref 的 K 局同种子配对胜率。来源：spec §2.4 L71；WDR §1.4 L65；W3S L29-30；types.ts:297-298。
- **联盟（coalition T / ∅ / N）** — 被强制/评估的行动子集；∅ = 空联盟（纯 π_ref 参照），N = 全联盟。来源：WDR §1.4；W32 §3.2；types.ts:295-296。
- **行动对（pair）/ 步距（step distance）/ 联盟值评估数 = 1 + k + |P|** — 交互阶数 2 时评估 |S|=2 行动组合，按步距分层报告；单窗口成本模型 = 低阶联盟被各对共享（非 2^|S|），另受 `--max-pairs` 机械截断。来源：WDR §1.6/§3。
- **二阶 Möbius 红利（dividend(S) / 二阶交互红利）** — `dividend(S) = Σ_{T⊆S} (−1)^(|S|−|T|)·v(T)`（|S|=2 时 = v({i,j})−v({i})−v({j})+v(∅)），逐种子配对差分后再 bootstrap；显著 >0 ⇒ 协同（synergy），显著 <0 ⇒ 干扰（interference，骰子/费用竞争）。来源：spec §2.4 L74-78；WDR 标题/§1.5；types.ts:312-319。备注：「Möbius」为下游称谓，spec 原文只写 dividend 公式。
- **单步读数（`WindowSingleReadingV1`，v({i}) − v(∅)）** — 单点联盟相对空联盟的势差（非交互读数）。来源：WDR §3/§4.2；types.ts:343-350。

### 3.2 强制与偏离干预

- **按位置强制 / 位置 ordinal** — spec §2.4 字面口径：按「该行动方自窗口起点起的第 ordinal 个行动决策」强制，并要求 `digest.round` 与记录一致（防跨轮漂移）；在 π_plan ≠ π_ref 的轨迹上极脆。来源：WDR §1.4 L66-67；W32 §5。
- **`ForcedActionPolicy`（强制政策包装）/ 回落 π_ref（fallback）** — 窗口侧装包装、对手侧裸 π_ref 的强制性政策；强制未匹配时退回参照策略继续。来源：WDR §1.4；W32 L135。
- **`DeviationPolicy`（偏离性策略）** — 在被干预位置不强制原轨迹行动、改用 π_ref 首个「不等于原轨迹身份」合法候选的政策。来源：WDR §8/§4.4。
- **`--intervention actual | deviation`** — L1 红利 CLI 的干预口径开关；actual = 强制原轨迹（spec §2.4 字面口径）；deviation = 偏离口径（L1 采用的工作口径）；旧产物缺失按 `actual` 读。来源：spec §2.4 L77；WDR §4.4/§8；types.ts:364-370。
- **恒为零（恒为零操作）** — 轨迹由 π_ref 自生成时，「按位置强制原轨迹行动」≡ 复现 π_ref 的确定性 rollout ⇒ v(T) ≡ v(∅) 逐种子相同 ⇒ dividend ≡ 0（与 K 无关，CI 恒 0）；这是干预与轨迹同源的恒等式，不是统计噪声、不是「无交互」；spec §2.4 前提 = 轨迹生成策略 ≠ π_ref。来源：spec §2.4 L77；WDR §4.1；W3S L32-33；W32 §5.4。
- **零扰动对（`zero_perturbation`）/ 有效扰动（effective perturbation）** — v(T) 与 v(∅) 逐种子完全相同的行动对 vs 逐种子有差异的少数对；σ_d 中位 59.8pp 只在有效扰动子集成立（主批中的有效扰动全部来自强制时的身份判定错误，不是交互信号）。来源：WDR §3/§4.2；W32 §3.3。
- **身份判定错误 / 候选差异** — 同身份多候选（如手牌重复卡）导致强制选中实例与 π_ref 不同，制造假「有效扰动」。来源：WDR §4.2/§7。
- **受控探针（四臂 actual / declareEnd / alternative / identity）** — `cli/probe-window-deviation.ts`：actual 臂应逐种子零差异（恒为零恒等式的机械自证），declareEnd 臂给出真偏离对照。来源：WDR §4.2/§8。
- **强制落点匹配率（`forcing_hit_rate` / `applied` / `total`）与未匹配原因（`misses`）** — 强制成功落地比例 `applied/total`（total = K × |T|），必须随读数一起报——`applied < total` 的联盟值不是该联盟的值；misses 直方图 = `not_in_candidates`（反事实局面下牌已消耗/骰子不足）/ `ambiguous`（弱身份候选不唯一）/ `wrong_round` / `ordinal_unreached` / `invalid_candidate`。来源：WDR §5；types.ts:216-221。
- **π_ref（参照策略 / `baseline-policy` / `PolicyPlayerIO`）** — 两侧同策略、search 关闭的基准策略；L1 主批数据由其自生成；spec 开放问题①：归因读数在多大程度上「相对于参照策略」（是否双参照报区间）。来源：spec §2.1/§九；WDR 口径护栏 L21。
- **π_plan（计划侧策略 / `PlanPlayerIO`）** — 计划侧执行的决策树策略（「π_plan」为下游记号，spec 原文无此符号）；与 π_ref 不等时位置强制脆弱。来源：W32 L13/§5。
- **actor view（`perspective_rule: "actor_view"`）** — 估值视角：每个窗口按「它自己那一侧」读取。来源：WDR 口径护栏 L22；types.ts:357-358。
- **wrong_round** — 强制落点未匹配主因：`ForcedActionPolicy` 的 ordinal 相对 rollout 起点计数，π_ref 续打与 π_plan 原轨迹在步数/轮次上分叉 ⇒ `digest.round` ≠ 原轨迹 round 被闸掉 ⇒ 只有第一个宏步（ordinal 0）稳定落地。来源：W32 §5 L132-135。
- **同种子配对续打（`runPairedContinuation` / `estimatePotential` / `estimateForcedValue`）** — 同种子注入 + 同 IO 配置 + search 关闭的续打协议；L1/L2 复用同一设施，与既有 Φ 读数同口径。来源：WDR §1.4 L73；W3S L75-76；W32 L148。

### 3.3 窗口切片（L1 机械设施）

- **窗口（window / 单回合行动序列 / `window_id`）** — 一个行动方在同一 round 内的行动序列（同 round + 同 turn）；`window_id = <game_id>:r<round>:s<side>`。来源：WDR §1.1/§1.3；types.ts:226-248。
- **`shouldSplitSequence`（切片判据）** — `window-extractor.ts` 的判据 = 同 round + 同 turn（同一行动方），与 combat-windows 一致。来源：WDR §1.1；types.ts:229-231。
- **切分子窗口（chunk 切分 / `long_sequence_offset`）** — 组内超 6 步按 `--long-sequence chunk`（默认）切成互切分子窗口，保证 |S|≤6 且兑现段不被丢弃；`long_sequence_offset > 0` ⇒ 该窗口是后半段兑现段（旧产物缺失按 0 读）。来源：WDR §1.3；types.ts:273-277。
- **真行动决策点** — canResume & phase=action 的暂停点中确实在等该行动方选行动的点（由 `sim.step(state,c)` 后指纹等于后续暂停点判定）。来源：WDR §1.2；W3S L26-27；types.ts:286-289。
- **结算中途暂停点 / 未识别(结算中途)** — 引擎在行动结算途中也会暂停（变异流表现为 `mutateExtensionState` 突发），非决策点、不强加行动，逐局写入 `window-slices.json` 的 warnings。来源：WDR §1.2/§2/§7。
- **语义状态指纹（`semanticStateFingerprint` / `state_fingerprint`）** — 只收可见局面（相位/回合/行动方/胜负、双方 active/血量/能量/附着/骰子/手牌/实体/已宣告结束），故意排除 extensions、iterators、牌堆顺序与过程日志（精确序列化签名会漏判结算途中的真决策点）。来源：WDR §1.2；types.ts:271-272。
- **行动身份（identity）/ 唯一身份 / 弱身份 / `ambiguous_candidates`** — 行动候选的机械标识；`useSkill#<defId>` / `playCard#<defId>` / `tune#<defId>` / `declareEnd` 为唯一身份；`switchActive` 未暴露 defId ⇒ 只在候选唯一时强制（弱身份）；`ambiguous_candidates` = 同指纹候选数（>1 ⇒ 身份不可分辨，强制时记 ambiguous）。来源：WDR §1.4；types.ts:259-268。
