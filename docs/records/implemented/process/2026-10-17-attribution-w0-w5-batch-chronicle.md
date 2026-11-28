# Agent Note: 归因管线 W0–W5 批次编年与引擎修复事故（自契约层迁入）

Status: implemented —— 各批次均已落地；本篇承接从八篇 attribution 契约剥离的批次战记（复核发现 G1），原始批报告在本机 `packages/gi-agent/output/attribution-testdata/`（`.gitignore` 产物区，未跟踪）。

## Problem

八篇 `docs/contracts/attribution-*.md` 成建制保留批次战记：W0–W5 批次编年、三次引擎事故的修复经过与 commit id、逐批验收读数。L4 契约只写现行口径，历史须归记录层；而原始 W 报告全部位于未跟踪的产物区，直接删除会让编年只剩本机副本。

## Decision

批次编年、引擎三修复事故、已知限制闭合、W4.1 权重修复与重采闭环、抽取期核验结论迁入本篇；契约剥离后只留现行口径与「来源」指针。

## 批次编年（W0–W5）

- **W0（引擎修复后回归验证）** — 三处引擎/适配器修复落地后的回归验证批，7/7 PASS。来源：todo W0；W0 全文；CUTOFF L58。
- **W1（branch-Q 产品化）** — W1.1 整局扫描 CLI ｜ W1.2 自适应 K（potential.ts）｜ W1.3 配对差分 CI（branch-q.ts）｜ W1.4 reflect 接入（先提案后接入）。来源：todo W1；W1 §1-§4；W1.4。
- **W2（轨迹 ΔΦ 口径改进）** — W2.1 environment 桶（classifySubject 判据优先级）｜ W2.2 Φ(s₀) 前移（opt-in `--include-opening`）。来源：todo W2；W2.2 全文。
- **W3（spec 分层路线推进）** — W3.1 L1 窗口层实测（恒为零发现）｜ W3.2 L2 宏行动层端到端｜ W3.3/W3.4 阻塞已量化。来源：todo W3；W3S；WDR；W32。
- **W4（遗留技术债）** — W4.1 credit 权重修复+backfill+重采 ｜ W4.2 序列化白名单核实闭合 ｜ W4.3 changePhase 帧边界豁免闭合 ｜ W4.4 三项 0 删除、6 处 deprecated 标注。来源：todo W4；W4A；W4B。
- **W5（训练侧对接，远期）** — Φ 作为 potential-based reward shaping 进 self-play（SIOP 正题）；前置 = W1.2 自适应 K + 训练管线对接方案；注意 V 头崩溃问题未解。来源：todo W5。

## spec 落地顺序（阶段 0–4）

阶段 0：修 `meta.turn` 含义 bug；阶段 1：L0+Φ 估计器（2026-09-25 完成）；阶段 2：L2/L3 接 reflect；阶段 3：L1/L4；阶段 4：RL 接入（r_t 进 reward_breakdown，AWR 加权）。来源：spec §八。

## 引擎三修复事故（断点见 CUTOFF-NOTICE-20260926）

- **Bug 1（gotWinner / falsy-winner 吞判负）** — `if (winner && ...)` 对 winner=0 为假 ⇒ side1 的 IO 判负/认输被记 `winner=null`，与真平局不可区分；修复 `winner !== null`（commit `00fc5c07`，game.ts:488）。修复后 IO 判负也记 winner ⇒ `draws=0` 不足以排除 IO 判负。
- **Bug 2（`resetState` 覆盖变异队列）** — `StateMutator.resetState()` 覆盖式重置 `_mutationsToBePause`（唯一调用点 `skill_executor.ts:179` 内联技能）⇒ 上次 pause 以来累积的变异从 `log[k].e` 永久消失；修复 = push 追加（commit `d51520cd`，mutator.ts:297）。修复后 12 局变异流由 7,479 条增至 14,720 条（+96.8%），旧数据缺约一半低层变异 ⇒ 变异流跨断点不可比；状态快照跨断点逐字节相同。
- **Bug 3（SimAdapter fullIndex 映射，高优先静默错动作）** — 引擎把 `chosenActionIndex` 索引进完整 slate（含 NO_DICE/NO_ENERGY 无效项），调用方拿的是 VALID 子集下标 ⇒ 传子集下标时引擎执行另一个动作（无效 ⇒ IO 判负；恰好有效 ⇒ 静默错动作）；修复 = SimAdapter.step 内部 valid→full 映射（commit `4ff21802`，sim-adapter.ts:78）。消费方 = bounded-searcher（6 处）、`run-branch-eval.ts`（246/280）、`replay-alignment.ts`（412）⇒ 历史 benchmark/分支评估/搜索读数跨断点不可直接比较。
- **施加方 fallback 告警虚增（telemetry inflation）** — 根因 = Bug 2 修复后首次可见的 `clearPhaseLogs` 相位边界变异使整 entry 差分被放弃；告警 119 → 608 但聚合归属不变（24 视角逐侧 damage 总量不变）。
- **快照对账 + 差额补录** — L0 兜底闭合：归因伤害 653 = 快照 HP 损失 653 完全闭合；Bug 2 修复后自然退化为 no-op。

## 已知限制的闭合（W4.2 / W4.3）

- **限制 A（序列化丢 class 实例）** — `serializeImpl` 对非 plain object 返回 null ⇒ `DamageInfo.source/via/damageType/fromReaction` 在日志中不可读；旁证链 = phaseDamageLog 长度差分 + pushRoundSkillLog 同侧性（283/283 零例外）；W4.2 核实闭合（commit `b890e62d` 注册表+白名单覆盖，Mutation union 无第三类 EventArg 载荷漏网）。
- **限制 B（收官斩杀无 skillId）** — `finalizeSkill` 在 `ended()` 检查之后才 `pushRoundSkillLog` ⇒ 最后一击无技能归属（原为 other 桶 ~4% 下界）；commit `ee3e001e` 修复 + 消费侧 `changePhase → gameEnd` 帧边界豁免后实测 other=0.00%。

## W4.1 权重修复、回填与重采闭环

- 旧闭式解退化为 (side, round==1, isWinner) 三元函数 ⇒ 权重只剩 6 个离散值、88.6% 行挤在 4 个值；修复后 `computeCreditDecay(ordinal, totalActions)` 权重区间 0.2–1.5。验收：重采后整局匹配旧公式 0/723 局、逐行匹配 12.0%。
- hongniu-mirror 病理：7 局（索引 1,5,6,40,45,66,90）因 `skipNextTurn`/`findReplaceAction` 路径在样本序列不可观测而不可重建 ⇒ 整局跳过不猜、逐条列出 gameId 后重采（661 行 = 1.1%）。
- 验收三组：A（ground-truth 逐行 exact-match）、B（apply 后重跑 changed=0 幂等）、C（对正确库 no-op），共 12,194 行、723/723 局闭合；单事务 DELETE 661→0（`legacyRowsRemaining=0`），未跑 VACUUM（留约 661 行空闲页）。

## 抽取期核验结论（四组）

- **A 组（`Möbius` 与 `π_plan` 出处）** — 「Möbius」称谓出自 WDR/todo，spec 原文只写 dividend 公式；「π_plan」记号出自 W32/todo，spec 原文无此符号。引用时区分规范原文与下游术语。
- **C 组（σ_d 两处口径不一致）** — 59.8pp（有效扰动子集，WDR §3）与 ≈0.45（噪声底探针）是不同口径，不可混用。
- **实际 TS 类型名** — `L1Window`/`L2Macro`/`L3Chain`/`L4Deck` 只是层名简称，无对应字面量类型；实际类型名以 types.ts 为准（`WindowSliceV1`/`WindowDividendEntryV1`/`MacroAttributionReportV1` 等）。
- **D 组（`PendingSample`/`value_prediction` 出处）** — 原核验称「出处应在未列入本次抽取的材料」，剥离时证伪：`PendingSample` 在 `self-play-collector.ts:194`、`value_prediction` 在 `training-protocol.ts:135`，原结论不采信。

## 原始批报告索引（未跟踪产物区）

全部位于 `packages/gi-agent/output/attribution-testdata/`（61 个文件，`.gitignore` 产物区，克隆/CI 不可见）：W0-regression-report.md、W1-REPORT.md、W1.4-reflect-wiring-proposal.md、CUTOFF-NOTICE-20260926.md、W3-status.md、window-dividend-report.md、_w32-unlock/W3.2-REPORT.md、W4.1-backfill-report.md、W4.1-recollect-report.md、EFFECTIVENESS.md 等；W2.2-opening-segment.md 是唯一被跟踪的批次文档（`packages/gi-agent/src/learning/attribution/`）。简称全表见 glossary「来源简称表」。

## Alternatives considered

- **不建记录直接剥离**：弃。原始报告未跟踪，删除即净损失。
- **把 `output/` 报告纳入 git**：弃。产物区按设计不跟踪（`.gitignore` 的 `output/` 行），且报告体积大、可由管线再生。
- **逐批次一篇记录**：弃。批次互相承接（W0→W4 一条因果链），拆六篇只会互链；远期 W5 与 spec 阶段 0–4 属计划，保留在 todo 真源即可。

## Consequences

- 本篇是批次编年与事故史的唯一家；契约的「来源」简称指针维持不变，但可解析性限于持有产物区的本机。
- 他机或 CI 需要原始读数时，须重跑产出管线或人工拷贝产物区。
- 后续批次（W5 及以后）的编年应直接写在记录层，不再进契约。
