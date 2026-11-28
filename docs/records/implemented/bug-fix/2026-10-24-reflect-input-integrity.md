# Agent Note: reflect 反思输入的三处读数丢失与三处要求冲突

Status: implemented —— 六个缺陷已在合并、统计、校验和轮次降级路径修复；离线测试通过，真实五模型锦标赛留待下一轮实测

## Problem

`plan:reflect` 的输入在进入模型之前丢了两组读数，提示词还要求模型自行合并统计并给出无法机械检查的逐规则判定。轮次用尽时，已合并 patch 的判定理由与完整复核状态也没有区分。

审计对象为 `packages/gi-agent/output/tournament-v40-5m/` 中五模型 × 8 卡组的 40 份 `reflect.reasoning.jsonl`，合计 158 条记录、6,909,858 字符。审计确认：40 份中 12 份以 `turn_cap_draft` 结束，其中 minimax-m3.1-flash 为 8/8、mimo-v2.6-flash 为 2/8、deepseek-flash 为 1/8、glm-5.3-flash 为 1/8；16 次 patch 命令被整条拒绝，其中 7 次是 `ruleRef` 或插入位置错误。每份 `ruleVerdicts` 中位数为 9 条，各 portfolio 的 global rules 总数为 257–572，不含 phases。deepseek-flash 的 8 份输出中 `keep` 判定为 0 条。

证据组合共有 320 组、12,492 局。320 组都缺 availability 与 preview-filtered 两个子集，319 组混有层化键和无前缀键。抽样的上游批 summary 存在这些读数，说明信息在 `mergeXViewSummaries()` 丢失，而不是对局 trace 没有产生。

## Decision

修复保留现有对局产物读取方式，在证据组合处补齐字段和来源，不要求重新生成 12,492 局的全量目录。证据组使用显式 schema 版本，旧组在下次组装时重新生成，新组在输入不变时跳过。

统计段直接提供官方合并读数。`predictionPostmortem` 引用这些历史读数，`revisedPredictions` 仍表示修订后的预测，不要求等于历史观测值。

逐规则判定改为机械覆盖检查。缺项通过普通 `check.issues` 回注，不增加 `protocolErrors`。轮次兜底采用 patch reason 判定保留与末轮模块请求限制，不改变命令与解释的输出顺序。

## 证据组合与来源归一

`tournament-evidence.ts` 的 `summary.json` 和 `evidence.fingerprint.json` 均写入 `schemaVersion = 2`。`groupUpToDate` 检查该版本、来源指纹、portfolio 标识、逐局来源和 `keyStyles` 合计。缺少当前版本的旧组即使来源指纹的其余字段相同也会重新生成。

`mergeXViewSummaries()` 合并 availability、preview-filtered、disabled、budget、perMethod 和 selectCardDecisions。budget 不是合并器推造的字段：`PlanTraceSummary.perRuleThenMissBudget` 现已沿既有聚合路径写入 `PlanBatchSummary`，非空时才出现在产物中，且不参与 constraint 减除。`fallbackRate` 的分母与 `batch-runner` 一致，剔除 selectCardDecisions。

`splitThenMiss()` 用 `source = "summary" | "missing"` 区分真实空映射与字段缺失。两个关键子集都存在时才为 `summary`。正常产物逐键满足 `availability + previewFiltered + constraint = thenMiss`；异常产物继续使用逐键下界为 0 的既有规则。`missing` 时 availability、preview-filtered、constraint 三条渲染行都明确说明 constraint 按 thenMiss 显示。

每局保留 `source = { relDir, planId, traceName }`。全部逐规则映射使用同一归一函数：已有层前缀的键不变；global、phase、opening、intent 等无前缀键按来源 `planId` 与 loaded portfolio 的 general/singles 计划标识匹配后加 `general:` 或 `single:<label>:`；匹配不唯一或没有匹配时写入 `legacy:`，不猜测层归属。`keyStyles = { prefixedGames, legacyGames }` 按来源批的键形态计局数，两项之和等于 `games`，并显示在 reflect 输入中。

## 官方统计与判定覆盖

多组统计段提供总胜场除以总局数的合并胜率、按局数加权的平均回合数，以及与各组读数同源 full digest 合计得到的 declareEnd 占比。两个 reflect system prompt 都说明这些值可直接引用，同时区分历史观测与修订后预测。

`reflect-integrity.ts` 的 `ruleVerdictCoverageIssues()` 检查本轮改动、三类零命中告警项和其余声明规则。未改动且不在告警中的规则要求紧凑 `keep`，所有必需项要求合法 verdict 和非空理由。单树使用 `collectRuleKeys(plan)`；portfolio 对 general 与每个 single 分别使用同一函数并保留层前缀。零命中声明键域继续使用 `collectReplayDeclaredRuleKeys`，不把脚本步伪造成静态回放可判定的规则。

reflect 的初始提示和逐轮反馈显示当前轮次与剩余轮次，最后一轮拒绝 `request_modules`。这些行为由 `agent-loop` 的可选开关启用；author 默认路径的初始提示和末轮模块请求不变。

轮次用尽时，兜底保留 `applyPlanPatch` 已从 patch reason 合成的最小判定，不重复添加或覆盖已有 `patchVerdicts`。产物增加 `reviewCoverage.status = "turn-cap-patch-salvage"`，明确说明判定只来自已合并 patch 或换轴理由，模型没有完成全量复核。逐条判定的 `source = "patch"` 与落盘树来源 `finalSource = "patches"` 保持各自原有口径。

## 验证

在 `packages/gi-agent` 实际执行了以下离线检查，没有调用付费 LLM，也没有启动真实五模型锦标赛：

- 以 `--dir src/runtime/plan-oneshot` 限定 Vitest 扫描目录，运行 batch-runner、thenmiss-split、reflect-integrity、agent-loop、run-plan-reflect-wiring、plan-prompts 六个文件：6 个文件、175 条测试全部通过。
- 以 `--dir scripts/ops` 运行 tournament-evidence：3 条测试全部通过。
- `pnpm exec gnx scripts/ops/tournament-selfcheck.ts`：32 项通过、0 项失败。夹具证明缺 schema 版本的旧组会重新生成，当前版本的新组会跳过。
- `pnpm check` 已执行，但全包检查被 `packages/mcp` 与 `packages/tactic-mcp` 的既有类型错误阻断。错误涉及 `StandaloneActionExecutor.ts`、`StandaloneMcpToolHandler.ts`、`FragmentResolver.ts` 和 `TacticToolContractValidator.ts`；输出没有指向本次修改的 gi-agent 文件。

包根直接启动 Vitest 会在扫描大量产物时长时间没有测试结果，因此上述命令使用 `--dir` 限定扫描目录。该处理只缩小测试发现范围，没有跳过所列文件中的任何测试。

新一轮 40 份模型输出尚未产生。`terminatedBy=final` 比例、完整判定覆盖率和 patch 拒绝率只能标为待下一轮真实锦标赛实测，本记录不声称这些模型侧结果已经验收。

## Alternatives considered

**只在提示词中说明旧产物缺字段。** 该方案不能让模型获得真实子集，仍会把 preview-filtered 错读为 constraint，因此没有采用。

**在 reflect 侧从逐局 trace 重算全部子集。** 12,492 局的读取成本与两套算法不一致的风险都高于在组合处保留已有聚合字段，因此没有采用。

**保留两代键，只添加文字说明。** 模型仍需自行推断层归属，审计已观察到这种推断消耗首轮预算并缩小修改范围，因此没有采用。

**允许模型自行加权统计，并要求 revisedPredictions 等于历史观测。** 前一句继续消耗推理预算，后一句混淆预测与观测。实现改为提供官方合并读数，同时允许修订后的预测偏离历史值。

**只检查本轮改动的规则。** 该方案不能检查未改动规则是否被复核，因此保留完整声明键域和紧凑 keep 要求。

**把 turn-cap patch 兜底标记为完整复核。** 这会伪造模型没有执行的检查。实现保留最小 patch 判定并显式标记降级状态。

**采用缺陷 6 的方案 a，调整命令与解释的输出顺序。** 该方案改变协议并可能影响推理深度。本次采用 b+c，不调整输出顺序。

## Consequences

新证据组与旧组在子集读数、键命名和 fallbackRate 上存在口径断点，不能直接比较对应数值。旧组会在下次组装时按 schema 版本重新生成，不需要单独执行全量重建。

模型必须用更多输出覆盖未改动规则，末轮也不能再用模块请求代替交付。轮次用尽时仍可保留已合并 patch，但下游能通过 `reviewCoverage` 区分完整复核与降级产物。

真实模型是否减少跨组口算、是否提高 final 完成率、修订强度是否变化，仍须由下一轮锦标赛和配对强度测量回答。离线测试只证明合并、归一、版本判断、覆盖检查与轮次行为符合当前契约。
