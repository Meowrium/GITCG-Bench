# Agent Note: 反事实与因果评估（术语与口径定义）

Status: proposed —— 下列术语对应的能力（cf-simulate / plan:cf-probe / cf_claims 求值）尚未实装，唯一定义来源是两篇 proposed 记录；本篇自契约层退回记录层，待能力落地后再以现行口径重回契约层。

## 背景

本文是「cf-simulate/plan:cf-probe/因果能力阶梯」术语与口径定义的唯一家，由 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md` 拆分而来（该文件现为入口与索引，名册 9.6 条指向本文）。「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用，未随拆分重排。

## 术语定义（原 glossary 9.6）

- **cf-simulate（反事实共享机械地基）** — aligned pair + action 干预 → `CfOutcome{feasible, mutations, deltas, postState}`；纯函数零 LLM；delta 口径复用 noop-cast 的 totalHp/boardDelta/energyDelta 三量。来源：plans/09-19-counterfactual-inference-eval-plan L38-62。
- **`plan:cf-probe`（反事实探针基准，A 线）** — 机械生成题目 + 分层抽样（fallback/thenMiss/threat-lethal 决策点全量保留）；题型阶梯 Q1–Q5 难度递增、各自独立评分；blind 变体只给局面 digest（E0 前身）；答案分布配平（no-difference ≤25%）防「全答没区别」退化策略；数值 delta 用桶判等（桶界 {0,1,2,3,4,5,6,≥7}）。来源：plans/09-19-counterfactual-inference-eval-plan L66-104。
- **cf_claims 求值（B 线，模型的主动通道）** — patch 协议 `falsifiableClaim` 旁新增可选字段（旧产物零字节影响）：action 干预走 cf-simulate 引擎分叉、when 干预走 plan-replay 静态回放；结果 hit/miss/no-target/unparsable 回注 statsNote，供下一轮模型看到自己的反事实预测；HarnessStats 增 cfClaims/cfHit/cfMiss/cfNoTarget/cfUnparsable。来源：plans/09-19-counterfactual-inference-eval-plan L115-141。
- **因果操作与证据预算阶梯（CausalOp.C1–C8 × EvidenceBudget.E0–E3；旧名 C1–C8 × E0–E3）** — 评估对象 = author/reflect 角色的 LLM；产物 = **能力剖面（向量），不是一个总分**：CausalOp.C1 层级识别 / CausalOp.C2 形式化（NL 因果陈述 → 可机检 claim 或 when 条件）/ CausalOp.C3 干预推演（rung 2，含 feasibility 子题型）/ CausalOp.C4 反事实推演（rung 3）/ CausalOp.C5 归因诊断（rung 3 必然性，扰动裁决）/ CausalOp.C6 可识别性判断（层级错配 ⇒ `underdetermined`）/ CausalOp.C7 校准（ECE/Brier/inconsistency/hallucinatedFeasibility）/ CausalOp.C8 主动取证（cf_simulate 调用频次 × 匹配率）；EvidenceBudget.E0–E3 = 证据预算四档（EvidenceBudget.E0 裸 digest / EvidenceBudget.E1 +关联证据 / EvidenceBudget.E2 +干预读数 / EvidenceBudget.E3 +反事实基准 δ_A）；**CausalOp.C3/C4 仅允许拉式证据**（推式 EvidenceBudget.E2 = 给答案），拉式 = 模型自己请求工具且不能请求被问的那个干预。来源：plans/09-21-causal-capability-ladder L22-63。
- **E1-overreach / 证据利用率 / 干预-反事实混淆差** — 三个剖面读数：EvidenceBudget.E1 条件下仍给出 rung-3 断言的比例（「拿关联层证据做反事实推断」的可量化形式）/ 同题 EvidenceBudget.E0→E1→E2 正确率增益分解（EvidenceBudget.E2 推式下仍答错 ⇒ 失败在 CausalOp.C1/C2 而非 CausalOp.C3）/ 同一状态上 CausalOp.C3 与 CausalOp.C4 的表现差（差值大 ⇒ 干预与反事实混为一谈）。来源：plans/09-21-causal-capability-ladder L66-68。
- **CLADDER（上游理论依据）** — 层级不匹配 ⇒ 原则上不可解；本方案按「模型必须做对哪些操作」逐项报告，粒度细于 CLADDER 按 rung 的三个总分；命名冲突决议 = 仓内三套 L 编号并存（cf-probe L1/L2/L3、opening-probe L0/L1/L2、Pearl L1/L2/L3），跨文档首写统一为 CausalOp/EvidenceBudget 前缀，opening 另用 OpeningStage 前缀。来源：plans/09-21-causal-capability-ladder L8/L13/L16-21。

## 来源简称

「来源」列的 plans/ 简称经迁移后指向本目录：

| 简称 | 记录 |
|---|---|
| `plans/09-19-counterfactual-inference-eval-plan` | [2026-09-19-counterfactual-inference-eval-plan.md](./2026-09-19-counterfactual-inference-eval-plan.md) |
| `plans/09-21-causal-capability-ladder` | [2026-09-21-causal-capability-ladder.md](./2026-09-21-causal-capability-ladder.md) |
