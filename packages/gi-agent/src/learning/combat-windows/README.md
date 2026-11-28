# combat-windows

战斗窗口管线：从 `runtime-plans` 会话产物提取 2–4 动作候选窗口、LLM 赛后结构化分析、本地验证并写入 `tree-lake`；另有 replay 对齐、library 评估与 concept 导出（[`cli/`](./cli/)，命令见 `pnpm combat-window:*`）。架构见 [combat-window-pipeline.md](../../../docs/combat-window-pipeline.md)。

> **⚠️ 口径断点（2026-09-26）**：本模块（`replay-alignment.ts` 等）同款经 VALID 子集下标调用 `sim.step`；commit `4ff21802` 之前的全部历史产出（窗口树、replay 对齐、library 评估、concept 导出）与修复后数值**不可直接比较**。
> 详见 [CUTOFF-NOTICE-20260926.md](../../../../../packages/gi-agent/output/attribution-testdata/CUTOFF-NOTICE-20260926.md)。
