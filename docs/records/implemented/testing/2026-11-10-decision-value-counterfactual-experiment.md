# Agent Note: 决策收益反事实实验（共享 r0 双臂对照，pilot）

Status: implemented — 预注册协议、A–D 实现与双模型 pilot 已落地；treatment 臂 0/4 封出定稿，主比较不可估计，结论限 pilot 与 V1

## Problem

提案 [决策收益评估与多步反事实改进方案](../../proposed/feature/2026-11-10-decision-value-and-counterfactual-routes.md) 认定：harness 缺少「动作收益是否兑现」的读数，反思奖励、证据与采纳设计因此把「少剩骰、少 fallback、规则多匹配」当成替代目标，尾盘消费、换人组合与路线改写的错误跨代保留。要判断把收益兑现读数与采纳反馈加进反思链是否会改变受测模型的最终表现，需要一次共享起点的双臂对照：同一份起始计划、同一批证据对局、同一批种子与座次，只有一个变量不同。此前没有这样的对照，也没有把过程读数与最终表现并列的报告。

## Decision

实验用共享 r0：2 个受测模型（deepseek-flash、qwen3.8-flash）× 2 个卡组（v4.0 莫皇草、雷狼）共 4 格，每格只起草一次 r0，逐字节复制成 shared-r0 / control-r1 / treatment-r1 三份读取起点；r0 同时作配对比较的第三臂。两臂唯一差异 = A 的收益兑现读数与 B 的路线比较证据段、C 的 portfolio 层归属注入、D 的 draft/final 采纳反馈，由两个默认 off 的开关控制，模型参数、证据目录、种子、座次、轮次、温度、思考强度全部相同。

预注册把种子分成 E1（证据）/ V1（评估）/ H1（封存）三池，每池 80 条显式 raw seed（每格 20 条，三个阶梯区间互不重叠）；评估每格 20 个 seed 簇 × 2 座次 × 3 个计划 = 120 局，证据对局每格 40 局。真实 LLM 单元 20 个（r0 起草 12、反思 8），调用硬上限 340。

实现按 A→B→C/D 顺序落地：A 是 `decision-value.ts` 的五读数四态内核（observed / not_observed / undecidable / missing，逐实例带层、ruleKey、priority、seq 归因与内层/外层分母）＋ `cli/decision-value-io.ts` 的取数层；B 是 `decision-value-routes.ts` 的同状态多步反事实（R-actual / R-switch-skill / R-end / R-declared，行动权每步 1 点、上限 3 步、对手按 declareEnd 桩结算、随机分支只报单分支）；C 是 reflect 的两段证据（`# Decision-value readouts` / `# Route comparison`）与逐层归属；D 是采纳反馈（只阻断机械可证明的 `not_observed`，防守与全部 undecidable 只作提示）。两个开关默认 off 时 prompt 与反馈逐字节等于旧实现。

执行结果：4 格 r0 与 4 格证据对局（各 40 局）全部完成，V1 评估完成 7 个臂-格（r0 4/4、control 3/4、treatment 0/4）；treatment 四个单元在两次真实运行中都是 `turn_cap_draft`（10/10 轮、salvage、未封 `portfolio.r1.json`），按协议记 missing，主比较 `T-vs-C` 与 `T-vs-R0` 四格不可估计。因此本批结论是「方案对最终表现的影响不可辨别」，不是「方案无效」。

可估计的并列比较是 `C-vs-R0` 三格：ds-d4 判 reject（配对 ΔWR −20.0pp，簇区间 [−20.0, −2.5]，MDE80 13.5pp）；ds-d7 inconclusive（−30.0pp，[−35.0, +5.0]，MDE80 27.6pp）；qw-d4 inconclusive（+15.0pp，[−7.5, +22.5]，MDE80 25.4pp）。三格方向不一致，且 ds-d4 用 v1 起草 prompt、ds-d7 与 qw-d7 为 v1 与 v2 混合、qw-d4 全 v2，按预注册不合并方向性结论。

过程读数只覆盖 r0 与 control 七个臂-格：已证明浪费（`generatedButUnusedDice` 的 not_observed 率）ds-d4 38.3%→39.6%、ds-d7 13.5%→16.2%、qw-d4 31.0%→22.9%；`unconsumedBuff` 全部 0（窗口内我方伤害都达到卡面最小增伤下界）；`unconsumedDefense` 无 not_observed，undecidable 18–34 条且 ds-d7/qw-d7 的可判分母为 0（这是「没有可判定的防守实例」，不是零浪费）；换人组合兑现率 93.3%–100%（口径 = 组合内至少一个可测受益分项非零，天花板效应明显）；路线可比点只占 1.4%–7.5%，差值为每点 ≤1 伤害量级的单分支读数。

## Implementation

产物在 `packages/gi-agent/output/decision-value-counterfactual-20261110/`：协议与配置（`EXPERIMENT-PROTOCOL.md`、`experiment-config.draft.json`、`seed-pools.draft.json`）、执行与审计（`experiment-manifest.json`、`FREEZE.json`、`RUN-AUDIT.json`、`t0-checks.json`、`h1-gate.json`、`llm-calls.jsonl`、`FAILURES.md`、`TREATMENT-RERUN.md`）、原始对局（`shared-r0/`、`control-r1/`、`treatment-r1/`、`evidence-r0/`、`paired-results/`）、过程读数（`process-readouts/`）、独立重算（`recompute-t6.ts`、`t6-recompute.json`）与最终报告（`EXPERIMENT-REPORT.md`、`EXPERIMENT-REPORT.json`）。

报告数字只用 `process-readouts/<cell>/<arm>/denominators.json` 的 totals 与 `byKind`（`sequenceOutcome` 只取 `kind=turn`）；`damageToOpponent` 是 gross，`netOppHpDelta` 只作对账；`sequenceOutcome` 的 per-rule 混合块不作结论。

读数重跑：七个臂-格用离线 CLI 从原始 trace 与 `game_state_log` 重跑，五个读数的分母、四态计数、`byKind` 与理由码直方图以及路线判定计数，与执行侧 `process-readouts/` 逐项相等（差异为零）。独立重算从头核对：r0 不可变副本逐文件 sha256（每个已封 control 臂 20/20 一致，唯一差异是 reflect 定稿后更新的可变指针 `portfolio.json`）、计划 `planId` 由内容重算并与文件内值相等、四个 r0 的 general/single `planId` 在三臂一致、每批 seeds 均属声明池且 H1 零出现、每格每臂 20 个 seed 双座次齐备、r0 与 control 的对手 planId 相同且等于另一卡组 r0、三个 `C-vs-R0` 配对读数逐项复算与执行侧一致。重算脚本退出码 0，`problems` 为空。

## Alternatives considered

- 把 treatment 的 salvage 树（`plans/general.r1.json` 等）当 treatment 臂去跑评估：不采用。协议要求「无合法定稿仍记 missing」，手工补 manifest 会污染身份与谱系审计，也会把生成失败伪装成方案效果。
- 为提高 treatment 封出率而增加 reflect 轮次或预算：不采用。轮次与预算是预注册的一部分，中途改动等于改实验；而且轮次耗尽是 adoptionFriction 的读数，不是要抹平的噪声。
- 合并三格 `C-vs-R0` 成一个总效应：不采用。三格方向不一致，且起草 prompt 版本不同（v1 / 混合 / v2），预注册明确禁止跨版本合并方向性结论。
- 用未开启的 H1 补样本：不采用。`h1-gate.json` 的 `eligible=false`（treatment 全缺、四格主比较不可算），H1 一次性读取的门槛未满足。
- 把 `C-vs-R0` 的 ds-d4 reject 读成方案效果：不采用。那是现行反思相对起始计划的退化，treatment 臂没有可评估计划。
- 用 v40 归档的实例数替代本批读数：不采用。v40 的实例只用于选卡组，本批读数由本批产物逐实例判定。

## Consequences

本批只能回答「这套预注册设计能跑到什么程度」与「现行反思相对共享 r0 在三格上的方向」，不能回答「加进收益读数与采纳反馈是否让受测模型更强」。结论限 pilot 与 V1 池，H1 未开启；两卡组且每格只有一个对手卡组的证据，不得外推到 8 卡组场景。

treatment 的 8 次真实运行（4 格 × 2 次）全部轮次耗尽，是最有价值的可执行性证据：D 层的「当前树感知关闭」在 3/4 臂上确实关闭了历史 finding（30 条 `[resolved/...]`），但剩余轮次被 patch 协议的无效 ruleRef 定位与 scoped `ruleVerdicts` 覆盖要求吃满。

路线读数不足以支撑执行期多步选择：可比点占比 1.4%–7.5%，差值为单分支、截断风险与非对称行动权并存，且两格方向相反（ds-d7 的 `damageDelta` 合计 r0 −28 / control −31；qw-d4 为 r0 +12 / control +24）。因此不满足评审 E 的前置证据，本轮不实施 E。

下一轮应先修可执行性（让 treatment 在同样的 10 轮内封出定稿）与提高路线可比点覆盖率，再谈扩大样本；在当前状态扩大样本只会重复 0/4 封出，且 20 簇的胜率分辨力本就只有 27–55pp ΔWR 量级，扩样目标应放在过程读数与封出率上。

详细读数、缺失清单与逐项原因见 [实验报告](../../../../packages/gi-agent/output/decision-value-counterfactual-20261110/EXPERIMENT-REPORT.md)。
