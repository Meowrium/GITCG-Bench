# Agent Note: 两层 portfolio 的对称对局与产物质量判定

Status: implemented — 两侧 portfolio 对局、代际 manifest、范围化复核与统一产物质量判定已接入 plan-oneshot 管线

## Problem

旧的两层 portfolio 只在计划侧生效。对手侧只能给单树 `planFile`，因此无法构造两侧都是 portfolio 的对称对局；对手侧的层化行为（General 与 Single 的先后求值）不进入证据，胜负差异无法归因到具体层。

反思协议要求模型对计划声明的**全部**规则给 verdict。长计划的规则数远超模型一次能复核的量，模型倾向批量写 keep，使 `ruleVerdicts` 不构成真实复核记录。产物只要结构合法就会写入文件：轮次耗尽的草稿、复核范围不完整的树、初始动作完全不可执行的树都能进入下一代。

r0 只有 General 与 Single 两个独立起草阶段，缺一个把两者放在一起看的组合审查会话。证据组不带对手代信息，相邻代对局与同代对局会被合进同一个分母。

## Decision

`plan:batch` 的 `opponent` 支持 `{"type":"plan","portfolio":"<manifest>"}`。两侧都是 portfolio 时各归档一份 `portfolio.side0.json` / `portfolio.side1.json`（portfolioId、routing、manifest 字段），trace meta 同时记 routing 与 portfolioId。`opponent.planFile` 保留为单树兼容路径，两者互斥。

执行期的每次决策都按层主序求值：action 与 chooseActive、mulligan、reroll、selectCard 都是 Single 未命中才继续 General；两层都未命中时 action 采用 General 的 `fallback.policy`，reroll 保留全部骰子，chooseActive 与 selectCard 交给引擎选第一候选，mulligan 保留手牌。trace 记实际 chosen 与命中层（`layer` / `layerLabel`）。静态回放用同一层序与同一 opening 求值（`openingChainDecisionOf`），portfolioId 与 routing 从归档读取。

Single 起草新增 `--general-plan <path>`：只用于 `--opponent-deck` 模式，与 `--opponent-set` 互斥；agentic 路径通过 `general_plan` 模块按段读取已定稿 General 全文，模块读取计入 `--module-budget`。

r0 的筹备为 `plan:author`（General）→ `plan:author --general-plan`（每个对手一个 Single）→ `plan:compose`（组合审查）。`plan:compose` 只接受 patch 与裸 final，拒绝全量稿；每轮合并后跑结构校验与初始动作检查，正式准入才写出 `plans/general.r0.json`、`plans/single.<label>.r0.json`、`portfolio.r0.json` 与当前指针 `portfolio.json`。

产物质量由 `assessArtifactQuality` 统一判定，author、reflect、compose 都用它。判定维度是终止状态、复核范围与初始行为：`status` 取 final / turncap-salvage / scope-incomplete / initial-action-unexecutable / failed，`admissible` 仅在 final、范围完成、初始动作可能可执行时为真。`turn-cap` 与范围不完整的产物只供诊断；正式准入才写 `reflect.reflection.json`、新一代 manifest 与 `portfolio.json` 指针。

反思的 `ruleVerdicts` 改为范围化复核：必填域 = 本轮改动键 + 证据涉及键 + 三类零命中告警键 + 模型显式复核的键。其余声明规则记 `not-reviewed`，不合成 keep。`reviewCoverage.status` 取 `scoped-complete` 或 `turn-cap-patch-salvage`。

manifest 代际固定：r0 同时写 `portfolio.r0.json` 与当前指针 `portfolio.json`；battle 与 measure 始终引用 `portfolio.r<N>.json`；reflect 读入 `portfolio.r<r-1>.json`、成功时写 `portfolio.r<r>.json` 并推进指针；同一代文件已存在且内容不同时报错，不覆盖；turn-cap 或范围不完整时不写新一代。

证据 schema 升到 3：组目录为 `vs-<dj>-r<opponentRound>`，summary 与 perGame 行带 `opponentModel` / `opponentRound`，不同对手代各成一组，不跨组合并。

## Alternatives considered

- 只保留 `opponent.planFile`：无法表达两侧都是 portfolio 的对称对局，对手侧层化行为进不了证据，胜负差异无法归因到层。
- 要求模型对全部声明规则表态：长计划下模型倾向批量 keep，读数不可信。范围化复核把必填域限制在改动、证据与告警涉及的规则。
- turn-cap 产物直接晋级：未完成复核的树进入下一代后，跨代读数不可比。改为只写诊断、不推进指针。
- 同代 manifest 按文件覆盖：会同时掩盖新旧产物冲突，下一轮装载无法判断用了哪一代。改为内容不同即报错。
- 给 model-tournament 增加本方卡组索引过滤：编排层要多一套索引语义，本次只需单本方卡组实验，改用一次性实验脚本直接调用现有 CLI。

## Consequences

单树 `planFile` 路径、旧证据（schema 小于 3）与无 `sampling` 的旧产物保持可读；旧证据组会按新版本重新生成。

失败可见：`admissible=false` 时退出码为 1，诊断留在 harness、transcript、prompt 与 replay-report；计划产物不写入文件。

成本固定：r0 每个（模型、本方卡组）是 1 个 General、D 个 Single 与 1 个组合审查会话；Single 读 General 全文计入模块预算，预算过小时 General 读取会挤占其他模块。

边界：整代 incomplete 时不推进指针、不启动下一代；证据按对手代分组，跨代读数不能直接混池比较。
