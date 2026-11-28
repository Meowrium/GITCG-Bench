# branch-eval

分支价值评估：从对局日志抽取候选动作，用同种子配对 rollout 估计各分支胜率/Q 值，并汇总为 report 槽位表（`report-slots.ts`）；入口 [`cli/run-branch-eval.ts`](./cli/run-branch-eval.ts)。

> **⚠️ 口径断点（2026-09-26）**：本模块经 `sim.legalActions()`（VALID 子集）下标调用 `sim.step`；commit `4ff21802`（fullIndex 映射修复）之前的全部历史产出（候选 Q、实际行动推断、report.md 汇总）**测量的是另一个动作**，与修复后数值**不可直接比较**。
> 详见 [CUTOFF-NOTICE-20260926.md](../../../../../packages/gi-agent/output/attribution-testdata/CUTOFF-NOTICE-20260926.md)。
