# Agent Note: GamePlanV2 意图网起草护栏与脚本反事实排查

Status: implemented — 已完成结构性起草护栏、提示词约束及骨架修正，并通过双模型 `n=128` 实测验证纯意图网分支；同步完成宏动作序列脚本的反事实对照实验。

## Problem

在游戏版本 `v4.0.0`、`qwen3.8-flash` 与 `deepseek-flash` 四卡组受控三臂消融实验（`r0` 至 `r1`）中，`GamePlanV2` 出现显著的静态结构指标优于 `GamePlanV1`、但实战对局胜率明显落后的背离现象：`v2-mesh` 与 `v2-mesh-script` 静态校验通过率均为 `40/40`，且 lint 密度较 `v1` 单调下降 `31.9%`，但在同种子配对对局中（`n=256` 合并 `r0+r1`），`v2-mesh` 对 `v1` 胜率仅为 `38.9%`（`qwen3.8-flash` 为 `32.8%`），`v2-mesh-script` 对 `v1` 仅为 `37.5%`（`qwen3.8-flash` `r1` 降至 `25.8%`），且 `qwen3.8-flash` 的动作回退率（`actionFallbackRate`）从 `v1` 的 `0.0%` 升至 `7.5%–7.7%`。

对全量消融日志、对局录像及 76 批零接口反事实实验的因果定位表明，退化主要由以下四个相互叠加的问题导致：

1. **无门控主动切换角色消耗全部骰子**：[mesh-skeleton.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/mesh-skeleton.ts) 为 `convert_*`、`convert_kill`、`setup_*` 建议规则将 `switchActive` 排在 `useSkill` 之后且不附带可执行骰子检查条件（`dice.*` 或 `self.canAfford.*`），模型采纳后在活跃意图的局部链头形成"1 骰反复切换出战角色直到无骰可行"的循环。
2. **局部泛用普攻规则遮蔽全局高收益行动**：无召唤物、状态或元素附着协同的宽入口意图中出现空条件或仅含 `dice.total`/`hand.count` 的 `normal_attack` 局部规则；由于 [rule-chain.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/rule-chain.ts) 将活跃意图的局部规则链整体前置到全局规则之前，这类局部普攻提前拦截决策并压制了全局支持牌、装备牌与元素战技。
3. **全局链 `general` 缺少无条件兜底结束动作**：`v2` 消融产物中部分 `unknown_deck`（`general`）计划的 `rules[]` 移除了 `when: [] -> then: declareEnd`，意图与全局条件均不满足时直接落入动作回退引擎。
4. **`script` 宏动作序列对第一回合出牌的抢占与门控空转**：在 [intent-machine.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/intent-machine.ts) 中，脚本步置于意图局部链最前端，第一回合高费用技能或切人步长期不满足 `checkpoint` 或强行抢先执行技能，一方面导致 `checkpoint_fail` 频繁发生（且 `on_checkpoint_fail: fallback-to-rules` 停留在同一游标），另一方面压制了全局支持牌与降费牌的打出顺序。

## Decision

本仓库当前采取"**只修可独立归因且已证明正向收益的意图网作者侧机制，不在缺乏正向证据时强改运行时优先级**"的策略，将修改收敛在骨架推导器、V2 专属作者提示词与可开关的严格校验规则内：

1. **修正机械骨架建议序与切人前置条件**：[mesh-skeleton.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/mesh-skeleton.ts) 新增 `switchDiceConditionsOf()`，为进攻和充能切人建议补充 `dice.<elem>+omni >= count`、`dice.total >= cost + 1`（零非能量骰费时 `dice.total >= 2`）以及默认非致命检查 `opp.threat.lethal == false`（`convert_kill` 除外），并将 `setup_<id>`、`convert_<aura>_<incoming>`、`convert_kill` 调整为 `useSkill` 在前、`switchActive` 在后。
2. **补充 V2 专属英文作者纪律**：在 [mesh-authoring.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/mesh-authoring.md) 与 [intent-script-advice.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/intent-script-advice.md) 追加 `Global-Complete, Intent-Delta` 与 `Local-first guardrails (hard-validated)` 条款，明确 `unknown_deck` 全局规则兜底完整性、非防卫性切人须带骰子条件、禁止无协同局部普攻兜底；V1 提示词与反思阶段提示词保持逐字节不变。
3. **在校验器中增加可按需开启的 `strictV2IntentGuards` 检查**：[validate.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/validate.ts) 在 `PlanValidationOptions` 新增布尔字段 `strictV2IntentGuards`（默认未开启，保证 `V1`、`batch-runner` 及历史归档兼容），并在 [run-plan-author.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts) 中于 `strategyForm === "v2"` 时开启，静态拦截 G1（无骰子或支付检查的主动 `switchActive`）、G2（无普攻协同且无斩杀/反应/伤下限限制的局部泛用 `normal_attack`）、G3（`unknown_deck` 保守策略下全局链缺少无条件 `declareEnd`）三类阻断项及 G4（仅脚本含爆发技能而无局部/全局规则备份）提醒项。

## Verification Summary

在 `v4.0.0`、`qwen3.8-flash` 与 `deepseek-flash`（`r0`，四卡组 `d0`–`d3`，与原消融完全相同种子与采样参数，本地仓库数据源 `GI_TCG_AUTHOR_ASSETS=repository`）上重跑两支新实验臂并完成配对对战，双模型合计成效如下：

| 对比组（双模型合并 `n=128`，`r0`） | 原旧版表现 | 新策略 1 表现 | 净差值 | 动作回退率变化 |
| :--- | :---: | :---: | :---: | :---: |
| `v2-mesh` 对参照策略（`vs Baseline`） | `73.8%` (`93-3-32`) | `80.9%` (`103-1-24`) | `+7.1 pp`（高于 `Old V1` `79.7%`） | `9.10%` 降至 `0.00%` |
| `v2-mesh` 配对交叉对局（`vs Old V1`） | `37.5%` (`48-0-80`) | `54.3%` (`69-1-58`) | `+16.8 pp`（`deepseek` `59.4%` / `qwen` `49.2%`） | `8.16%` 降至 `0.00%` |
| `New v2-mesh` 配对对局（`vs Old v2-mesh`） | — | `61.7%` (`78-2-48`) | 自对照净胜 `+11.7 pp` | `0.00%` |
| `v2-mesh-script` 对参照策略（`vs Baseline`） | `64.1%` (`81-2-45`) | `75.4%` (`95-3-30`) | `+11.3 pp` | `12.44%` 降至 `0.00%` |
| `v2-mesh-script` 配对交叉对局（`vs Old V1`） | `40.2%` (`51-1-76`) | `42.6%` (`54-1-73`) | `+2.4 pp` | `12.44%` 降至 `0.00%` |

- 全仓回归验证：`gi-agent` 关联测试集共 `453/453` 用例通过，`tsc --noEmit` 通过；对原消融解压出的 `80` 棵 `v2` `r1` 树运行静态扫描，默认关闭护栏时 `80/80` 兼容通过，开启护栏时精确检出 `v2-mesh` 7 棵（G1）与 4 棵（G3）、`v2-mesh-script` 15 棵（G1）/ 3 棵（G2）/ 6 棵（G3），新起草的 `32/32` 棵树后验 G1/G2/G3 违规全部为 `0`。

## Alternatives considered

1. **直接强制关闭或删除 `script` 模块（`CF-1 strip-script`）**：针对已冻结的 `32` 棵策略 1 `v2-mesh-script` 树进行去脚本反事实重跑（`n=128` 配对同种子对局），仅移除 `intent.script` 即令对 `Old V1` 胜率从 `42.6%` 回升至 `48.0%`（其中 `deepseek-flash` 从 `46.9%` 升至 `54.7%`、`qwen3.8-flash` `d0` 从 `8-0-8` 升至 `11-0-5`）。原因在于原版 `v2-mesh-script` 的脚本步在第一回合压制了低费高回报手牌的优先打出（R1 首动打出卡牌局数由 `71/128` 恢复至 `107/128`）。但未采用一刀切删除方案，仍保留开关以供后续细粒度改进。
2. **让非斩杀 `script` 步在规则链中让位于全局 `playCard` 与应急保命规则（`CF-2 scriptYieldToUrgentFloor`）**：在 [rule-chain.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/rule-chain.ts) 与 [plan-player-io.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts) 临时通过环境变量实现实验性优先级调整并完成 `640` 局反事实实测（未修改默认值）。实测结果在策略 1 新树上全面恶化：双模型合并对 `Old V1` 从 `42.6%` 降至 `40.2%`（`deepseek-flash` 从 `46.9%` 降至 `40.6%`），对参照策略从 `75.4%` 暴跌至 `66.8%`（`qwen3.8-flash` 从 `67.2%` 降至 `57.8%`、`deepseek-flash` 从 `83.6%` 降至 `75.8%`）。深入日志分析表明，无差别让位于所有 `playCard` 会使高费用或次优全局行动牌在首动耗尽骰子，使随后依赖骰子的组合步无法启动，同时 `checkpoint_fail` 仍维持在 `1,784` 次高位。因此已将该实验性改动从上述两个运行时文件中完全回退，不在主线代码保留。

## Consequences

1. **纯意图网路径已满足推进多轮演化条件**：`v2-mesh` 臂消除动作回退并在 `r0` 双模型对比中确立对 `V1` 的配对胜率优势，可直接用于 `r1`/`r2` 反思演化与后续实验。
2. **`v2-mesh-script` 保留现有行为并记录明确改进思路**：当前保留原始执行器优先级不变，供后续重新探讨时重点验证两项更精准机制——仅对真实零费用或净回骰的资源铺场牌让步、以及为连续 `checkpoint_fail` 增设每激活熔断阈值以终止重复空转。
3. **跨轮反思的兼容性保持不受影响**：由于 `strictV2IntentGuards` 默认关闭，历史产物、反思与对局运行器在装载旧树时不会触发非预期拒收。
