# Agent Note: D 层条件关闭进入真实 smoke 后的封出与剩余失败

Status: implemented — `condition-excludes-witness` 在 ds-d4 第 7 轮关闭 3/3 条 blocking 并促成合法封出；qw-d4 仍 10 轮 `turn_cap_draft`，剩余失败定位在阻断反馈投送

## Problem

D 层（`--decision-value-adoption`）此前只承认两种关闭：规则被删（`rule-removed`）与规则不再产出被指控动作（`action-not-produced`）。前几轮 treatment 的死因都是「规则还在、浪费实例还在」：模型按反馈改了 `when`，但旧状态读数仍反复阻断，于是只能在最后几轮删规则。attempt 3 的两格都是 `turn_cap_draft`（10/10、salvage、无 `portfolio.r1.json`），封出率 0/2。

t1 先用 attempt-3 归档做了零 LLM 可行性门：在同一份证据、同一棵第 9 轮树上，把修订后的 `when` 在**原始失败决策点**的状态签名上做三态求值，可以机械判定「该规则在该点不再触发」。合同要求逐实例、同层同键唯一、对齐执行期归因、任何 `unknown` / 缺字段一律继续阻断。实现（t2/t9）落在 `decision-value-adoption.ts` + 新增的 `decision-value-witness-replay.ts`，接线只在 `--decision-value-adoption on` 的臂上生效。

本轮要回答的是：把这个机制放进真实运行后，封出率有没有变化，变化能不能归给它，以及 qw-d4 剩下的是什么问题。

## Decision

按既有预注册跑 ds-d4 / qw-d4 两个 treatment 单元（各 ≤10 轮、同 seed、同证据、同 prompt），不新增模型、不加轮次、不换证据；执行后由独立成员从原始 harness / transcript / 台账重算，并写成本记录与报告。

结果与归因（重算口径见报告，生产函数同源）：

- **封出率：d4 两格 0/2 → 1/2；treatment 全集 0/4 → 1/4。** ds-d4 从 `turn_cap_draft` 10 轮变成 `final` 7 轮，写出 `portfolio.r1.json`（371 B，lineage general `a40674050b51` / single:7 `3bbadb4c4c87`）。qw-d4 与 attempt 3 同形：10 轮、salvage、无 `portfolio.r1.json`。
- **ds-d4 的封出轮归因是条件关闭。** turn 5 的 final 被拒时 3 条 blocking 全部指向 `general:global:18`（`when` 只有 `self.aliveCount<=2`，在 3/3 决策点为真 ⇒ 按合同 keep）；turn 6 的 patch 只改这条规则的 `when`（加上 `dice.total>=2`）；turn 7 的 final 通过，同一 3 条在 3/3 决策点为假 ⇒ `condition-excludes-witness` 关闭 3 条，blocking 归零。两轮之间没有其它规则改动，关闭是封出的唯一机械原因。
- **qw-d4 的 0 次关闭是正确判定。** 最后 final（turn 10）仍阻断 3 条，全部指向 `general:global:22`；该规则 `when` 里的 `anyOf(opponent.declaredEnd==true OR dice.total>=1)` 在 3/3 决策点为真（dice 1=1），合取不可能整体为假，prover 按设计 keep。attempt 4 的 5 次合并 patch 里没有一条改过这条规则。
- **qw-d4 的剩余失败是反馈投送，不是机制不适用，也不是状态覆盖。** turn 6 与 turn 8 的 blocking 候选都是 28 条（`general:global:25` 25 条 + `global:22` 3 条），按「同 ruleKey 实例数降序」只发出 8 条，**两轮 8 条全部是 global:25**；`global:22` 的三条直到 turn 9 删掉 25 之后（turn 10）才第一次进入反馈，此时已无轮次可改。
- **成功轮不落盘是结构性缺口。** 封出轮走 `(final passed validation)`，transcript 只写这一行，没有 issues / advisory，因此 `[resolved/condition-excludes-witness]` 不会出现在任何落盘产物里；`[decision-value] 逐条证明 …` 只是 reflect 子进程的 console 输出，编排器不落盘。所以「落盘 condition 计数 = 0」不能读成「机制没生效」；本轮的封出归因是重算（相邻被拒轮的 blocking 与 `issues+advisory` 总数被逐字节复现，作为重放保真性的锚点）。
- **主比较仍不可估计。** 没有 treatment 评估批（0 个 `paired-results/<cell>/treatment`，9 份 `summary.json` 里 0 份 planId 命中 r1 计划），`T-vs-C` / `T-vs-R0` 保持 missing；H1 `eligible=false`，E / ISMCTS 未开。封出率只回答「协议能不能在 10 轮内合法定稿」，不改写成胜率或模型强度。
- **预算**：本轮新增 17 次真实调用（ds 7 + qw 10），累计 309 → 326（授权上限 329、硬上限 340）；未补跑、未换模型、未缩证据。

报告：[SMOKE-RECOMPUTE.md](../../../../packages/gi-agent/output/decision-value-condition-closure/SMOKE-RECOMPUTE.md)（人读）与 [SMOKE-RECOMPUTE.json](../../../../packages/gi-agent/output/decision-value-condition-closure/SMOKE-RECOMPUTE.json)（机器可读）；重算脚本 [recompute-smoke.ts](../../../../packages/gi-agent/output/decision-value-condition-closure/recompute-smoke.ts) 与装配 [build-recompute-md.ts](../../../../packages/gi-agent/output/decision-value-condition-closure/build-recompute-md.ts)。执行记录见 [smoke-report.md](../../../../packages/gi-agent/output/decision-value-condition-closure/smoke-report.md)。

## Alternatives considered

- **把落盘的 `resolved` 计数当封出归因**：不采用。封出轮没有落盘明细，计数为 0 只说明「没有观测到」，不能反过来证明「没有发生」。归因改用生产 prover 在同一证据、同一棵树上重算，并先复现相邻被拒轮的反馈作为保真性锚点。
- **为了两格都封出而调轮次、换更强模型或放宽收尾闸**：不采用。轮次、模型、证据都是预注册变量；中途改动等于换实验，也会把「反馈投送不足」误诊成模型能力问题。
- **放宽 D 层阻断（例如允许把 `unknown` 当假、或按 ruleKey 批量豁免）**：不采用。那会把不可判的点当成已修复；本轮 ds 的 3 条之所以能关，正是因为对应字段全部可静态还原、且 trace 归因同键。
- **把 salvage 树或手工补的 `portfolio.r1.json` 记成封出**：不采用。salvage 不是合法定稿；qw-d4 的 `plans/general.r1.json`（`234d00f05062`）只是 salvage 落盘的计划层。
- **用 `C-vs-R0` 或其它起草版本的读数替代主比较**：不采用。主比较缺批就记 missing。
- **同时上 B（final 调度）、加轮次、扩样本**：不采用。剩余失败类型已定位到单一机制（阻断反馈的逐规则覆盖），捆绑多项改动会让下一轮读数无法归因。

## Consequences

- `condition-excludes-witness` 首次在真实运行里闭合了 D 层阻断：3 条实例、1 格封出；机制在「条件确实不再触发」时工作，在「条件仍为真」时保守保留（qw-d4 的 3 条），两类判定都能逐条给证明。
- 封出率变化与方案效果被明确切开：没有 treatment 评估批，主比较保持 missing，不写方向性结论，不扩大样本。
- 下一轮的唯一优先候选是 **C（反馈投送）**：D 层 blocking 按 ruleKey 覆盖（每轮至少露出每个候选规则一条），而不是按同键实例数取前 8；判据是「发出的行覆盖当轮候选里出现过的每个 ruleKey」，可用本轮归档做零 LLM 重放对比。执行它需要重新签发授权（累计已 326，余量 14 次调用）。
- 结构性缺口留待单独决定：成功轮的 `resolved` 摘要若要可观测而非重算，需要在 harness 侧档落盘；本轮不改生产代码去补它。
