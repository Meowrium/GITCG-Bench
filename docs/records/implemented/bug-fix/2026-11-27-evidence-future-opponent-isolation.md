# Agent Note: seedPools 旧反思路径排除当代对手

Status: implemented —— 代码、回归测试和恢复前证据审计均已完成

## Problem

启用 seedPools 的旧反思路径在生成 E_r 证据时，可能读取已经先完成的第 r 代链批。链批是否出现取决于其他反思单元的完成时间和 battle 调度顺序，因此同代各单元可能得到不同的证据集合。

NeSy-FM V2 的 DeepSeek deck 3 在 r1 遇到 `deepseek-flash@r1__vs__deepseek-flash@r0/0-vs-3`，其种子 `31581012..31581015` 属于 V1，不属于 E1。白名单检查正确拒绝了这些种子，但旧路径本不应读取这批目录。保留链批供评级和下一代反思使用是必要的；问题仅在当代反思的读取范围。

## Decision

启用 seedPools 时，所有旧反思路径都显式使用 `excludeFutureOpponents: true`。第 r 代反思只能读取对手代次不超过 r-1 的对局，严格对应 `E_r = V_{r-1}`。

不修改种子池访问契约，不修改历史种子文件，不删除已完成的当代链批，也不向 E_r 追加任何 V_r 种子。未启用 seedPools 的旧实验保持原有行为。

## Implementation

[model-tournament.ts](../../../../packages/gi-agent/scripts/ops/model-tournament.ts) 在 `evolveProducer` 调用 `buildEvidenceGroups` 时，只要存在 seedPools 或已完成批目录限制，就传入 `excludeFutureOpponents: true`。原有 `allowedBatchDirs` 行为不变。

[tournament-evidence.test.ts](../../../../packages/gi-agent/scripts/ops/tournament-evidence.test.ts) 使用同模型相邻代链批覆盖两个方向，并给当代批次写入不可解析的 summary。测试证明收集器在读取 summary 前跳过这些目录，同时仍接受上一代证据。

[model-tournament-seedpools.test.ts](../../../../packages/gi-agent/scripts/ops/model-tournament-seedpools.test.ts) 增加非 `newReflectPath` 的 `evolveProducer` 测试，确认 seedPools 路径传入 `excludeFutureOpponents`，且不自动附带 `allowedBatchDirs` 或 `regularTraceFiles`。

## Verification

相关测试结果：

- 证据隔离与种子池测试：22 项通过。
- 锦标赛编排与冠军选择测试：40 项通过。
- `pnpm check`：TypeScript 无错误。

恢复前审计读取三个已完成 r1 单元的 `evidence.fingerprint.json` 和 `summary.json`：

```text
evolve|deepseek-flash|v4.0|0|r1
evolve|deepseek-flash|v4.0|2|r1
evolve|qwen3.8-flash|v4.0|1|r1
```

每个单元都有 4 个证据组，所有来源的 `opponentRound` 均为 0，summary 标签均为 E1，没有当代批混入，因此无需作废重跑。

DeepSeek deck 3 在独立审计目录重放证据生成，结果为 4 组、48 局，全部来自 E1/V0。`deepseek-flash@r1__vs__deepseek-flash@r0/0-vs-3` 及其 `31581012..31581015` 被跳过。审计产物保存在 `output/nesy-fm-v2-turn8-evidence-fix-audit-20261127/deepseek-deck3-r1/evidence-audit.json`，正式 `state.json` 未参与重放。

## Alternatives considered

向 E_r 增加当代链批白名单的方案被否决，详见 [原方案审核记录](../../rejected/bug-fix/2026-11-27-chain-evidence-seed-whitelist.md)。该方案会让证据集合取决于调度先后，并允许当代反思读取 V_r。

删除当代链批也不是可行修复：这些批次仍属于当代评级，并可由下一代按种子池轮换规则使用。保留文件并限制当代反思的读取范围，可以同时保持实验产物完整和 E_r 隔离。

## Consequences

启用 seedPools 后，同代反思不再受其他单元完成速度和 battle 调度顺序影响。当代链批仍保留在正式产物中，下一代可以通过 `E_{r+1} = V_r` 使用它们。

实验恢复时无需清理已有证据目录。旧证据指纹仍按来源批列表判定；修复只阻止当代来源进入新证据集合。
