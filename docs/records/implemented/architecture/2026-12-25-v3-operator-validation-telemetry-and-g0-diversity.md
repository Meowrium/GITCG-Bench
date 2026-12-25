# Agent Note: V3 演化管线三项领域无关改进（算子校验、机制遥测与 `g0` 分层多样性）

Status: implemented —— 三项改进均以 opt-in / 向后兼容方式合入并通过单测与历史数据回放核验

## Problem

在 [2026-12-25-me2-guardrails-v2-ab-results.md](../testing/2026-12-25-me2-guardrails-v2-ab-results.md) 与 [2026-12-25-v3-synergy-blindspot-diagnosis-results.md](../testing/2026-12-25-v3-synergy-blindspot-diagnosis-results.md) 收案后，确认了制约 V3 演化的三类领域无关瓶颈：第一，候选树在算子 COR 之外才暴露 `fallback` 缺失、`intents[].kind` 非法、未知字段与 `predictions.keyThreats` 非数组，导致 `20` 棵终稿仅 `8` 棵进入评估；第二，`MetaInsight` 的压缩历史只保留远代冠军一行，完全丢失技能施放、爆发回合、状态覆盖/共存与元素反应频次；第三，`g0` 起草缺少按合法首发、无关键牌基线与跨角色持续状态生产/消费分层的引导，且仅按意图名难以区分真实行为。

## Decision

全部三项改动均严格保持**零卡组/卡号硬编码**与**默认关闭（opt-in）向后兼容**，不修改既有 `prompts/v3-me-*.md` 字节：

1. **算子校验与缺省 `fallback` 补齐**（提交 `70dd495af`）：在 [v3-population-operators.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-operators.ts) 中新增 `DEFAULT_V3_POP_FALLBACK`（`{ policy: "conservative" }`），`normalizeV3PopArtifactPlan` 仅在 `raw.fallback === undefined` 时补默认值（绝不覆盖显式合法或非法对象）；新增 `operatorPlanValidationIssues` 与 opt-in `strictPlanValidation?: boolean`，在 `crossoverRaw` 与 `insightMappingRaw` 的 COR 循环内提前跑完整 `validateGamePlan`。
2. **领域无关机制遥测与路线保留压缩历史**（提交 `ffc6b99df`）：新增 [v3-mechanism-telemetry.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-mechanism-telemetry.ts) 提供 `routeSignatureOf`、`aggregateV3MechanismTelemetry`（含 `burstCastRate`、`meanFirstBurstRound`、`zeroTriggerStatuses`、状态对共存、反应频次与低频路线仅报计数）与 `formatV3MechanismSummaryLine`（单行紧凑、剥离 V/H 与思维链/路径标记）；在 [v3-population-history.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-history.ts) 为 `V3HistoryEvaluation` 增加可选 `routeSignature` / `mechanismSummary`（写入校验禁 V/H、CoT 与路径），并为 `historyForModel` 增加 opt-in `includeMechanismTelemetry?: boolean`（开启时在更早代保留每个不同路线的最佳 `confirm` 代表 `route-rep`）。
3. **`g0` 分层多样性引导与行为开局签名**（提交 `625cb8c4d`）：在 [population-author-note.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/population-author-note.ts) 新增 `parsePopulationExcludeEnvelope`（兼容旧 `parsePopulationExclude`）、`buildStratifiedDiversityGuidance`（轮换未覆盖合法首发、要求无关键牌基线、并在互补槽位引导跨角色持续状态生产/消费协同核算）与 `behavioralOpeningSignatureOf`；在 [v3-population-actors.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-actors.ts) 新增 opt-in `stratifiedDiversity?: boolean` 与 `previousOpeners?: readonly number[]`。

## Alternatives considered

- **直接默认开启三项新开关并改写 `prompts/v3-me-*.md`**：会破坏既有对照臂的逐字节可比性与历史单测基线；保持 opt-in 可让后续付费 A/B 只切换明确自变量。
- **在历史压缩里直接塞入完整 `formatV3MetricPromptSection` 或全量逐局日志**：上下文膨胀且容易泄漏远代明细；采用每路线单行 `route-rep` 与 `maxChars=360` 的 `formatV3MechanismSummaryLine` 在紧凑预算内保留异构路线与零触发机制。
- **针对特定卡组或卡号硬编码协同规则**：违背泛化评估原则；三项能力全部基于任意 3 角色卡组与引擎通用状态/反应/技能类别实现。

## 验证结果（费用 ¥0）

- **单元测试与类型检查**：
  - Step 1：[v3-population-operators.test.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-operators.test.ts)（51/51）+ `v3-population-operator-ports.test.ts`（30/30）= **`81/81` PASS**，`tsc --noEmit --pretty false` 0 错误。
  - Step 2/3：[v3-mechanism-telemetry.test.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-mechanism-telemetry.test.ts)（2/2）+ `v3-population-history.test.ts`（24/24）+ `population-author-note.test.ts`（23/23）+ `v3-population-actors.test.ts`（32/32）= **`81/81` PASS**，`tsc --noEmit --pretty false` 0 错误。
- **历史归档数据离线回放核验**：
  - Phase B 全部 `20` 棵终稿树：`6` 棵缺失 `fallback` 中 **`5` 棵**经 `normalizeV3PopArtifactPlan` 直接恢复通过；其余 **`7` 棵**含真校验问题的树（`unknown field` `4`、`predictions.keyThreats` 非数组 `2`、`unknown intent kind` `4`）全部被 `operatorPlanValidationIssues` 在 COR 内命中。
  - Phase C 8 棵 `g0` 候选：关闭 `includeMechanismTelemetry` 时旧压缩历史仅 `95` 字符（无 `route-rep`）；开启后为 `1,467` 字符，保留全部 8 条 `route-rep` 与 `s111042` / `s111041` / `co=field+114053` / `rx=superconduct` 读数（`0` V/H 泄漏）。
  - 行为开局签名准确区分 `P0`（`leads=1104,1402|cond=1|sw=1402,1405|skc=none`）与 `P2`（`leads=1405|cond=0|sw=1104,1402,1405|skc=1104,1402,1405`）。
