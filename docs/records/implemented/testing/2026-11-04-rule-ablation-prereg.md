# Agent Note: 通用预注册规则消融（plan:rule-ablation）

Status: implemented — 新设施与 plan:ablate 并存；G1 原公式、旧 output 与真实大实验均未改动

## Problem

锦标赛改进需要回答「把一条明确声明的规则从计划里拿掉，会怎样」，但现有读数不能承担这个问题。`perRuleHits` / `perRuleThenMiss` 是**决策点计数**：规则是否命中取决于当时的局面和此前行动，匹配局与未匹配局可能存在系统性局势差，因此“命中局胜率 − 未命中局胜率”至多是条件关联，不是规则带来的胜率增量。G1 原公式还要求把标签在局之间重排、按结果挑规则，这两点都不满足因果估计的前提。

已有 `plan:ablate` 服务的是另一条链路：它从 reflect 的 `ruleVerdicts` 出发，验证 `falsifiableClaim`，并绑定当时的 oracle/engine-only 判据与 portfolio 结构。它没有提供“任意一份计划 + 任意若干条预注册 ruleRef”的通用入口，也不会冻结候选集、不会按预注册数量做多重比较校正。若把新需求硬塞进 `plan:ablate`，会改变既有 verdict 语义，并让历史产物与新判据混在一张表里。

## Decision

新增独立设施 `plan:rule-ablation`，与 `plan:ablate` **互补、不替换**：

- 输入一份 `rule-ablation-prereg/1` 预注册文件。它冻结 base 计划与对手的文件 sha256 / 内容寻址 planId、side、双方牌表、数据版本、seedBase、games、先手交替与座次成对设置、**主端点**、alpha 及**候选规则全集**（`remove` 或带 `when`/`then` 的 `revise`）。
- 跑任何一局之前做 all-or-nothing 校验：身份逐项一致；每条 `ruleRef` 恰好命中一条规则（不存在、多义、opening/script/add/portfolio 层前缀都拒绝）；消融后的计划必须与 base 有**实质内容差异**（只改 `reason`、谱系或生成元数据不算）；合并结果过 `validateGamePlan`，且 `parentPlanId = base.planId`、`derivedFromPlanId` 省略（直接子代）、`planId = computePlanId(content)`。
- base 与每条消融臂用同一 `seedBase/games/alternateFirstPlayer/seatPairs/对手/gameVersion` 重跑。主端点可用 `winRate`（0/0.5/1 平局半分记分）或机制读数（`coverage`、`fallbackRate`、`rounds`、`ruleHits`）。**配对单位随座次设计**：普通 `alternateFirstPlayer` 按 `(seed, planSide)` 独立对；`seatPairs=true` 时同 seed 的两侧共享开局随机性，bootstrap 按 **seed 簇**重采样、符号检验按 seed 聚合。
- 统计：逐配对差 `arm − base` 的百分位 bootstrap CI，CI 水平用 **Bonferroni 校正后的 alpha**（分母 = 预注册规则数，不因 not-run 或结果缩小）；另报双侧精确符号检验。CI 排除 0 且 `p < 校正 alpha` 才给方向。**deriveVersion 闸**：base 缺 `deriveVersion`（旧产物）或某臂与 base 不一致 ⇒ 该臂置 `insufficient`、`effect.descriptive=true`、`significant=false`，只作描述；`integrity` 落报告。**臂身份闸**：臂 summary 的 `planId`、`seatPairs`、对手身份必须与变体/预注册一致，否则置 `not-run`。
- 报告逐臂写 `estimated|insufficient|not-run`，并固定一段判读边界：这是**该干预下**的效果估计，不是规则普遍因果有效的证明；`constraint-miss`、coverage、fallback、规则命中数与胜率是不同读数，单独一个都不能推出普遍强度；同 seed 配对只保证开局段与座次对齐。

## Implementation

- `packages/gi-agent/src/runtime/plan-oneshot/rule-ablation.ts`：预注册解析、身份比对、ruleRef 解析（不存在/多义/不支持）、消融计划构造（复用 `plan-patch` 的 `remove`/`revise` 与 `plan-lineage` 的 `applyReflectLineage`）、`(seed, planSide)` 配对、`seatPairs` 的 seed 簇 bootstrap / 按 seed 聚合符号检验、臂身份核对、Bonferroni 校正与 Markdown 渲染。模块不读盘、不跑引擎。
- `packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rule-ablation.ts`：CLI 薄壳与可注入依赖。写入边界只有 `--out`：`frozen-candidates.json`（候选 planId/文件 sha256/谱系/差异摘要）、`base/plan.json`、`arms/<id>/plan.json`、`rule-ablation-report.json`、`report.md`。`--dry-run` 完成全部校验与冻结后落全 `not-run` 报告，不跑对局；exit `0` = 报告已落，`1` = fail-fast（0 对局）。臂身份（`planId` / `seatPairs` / 对手）与 `deriveVersion` 可比性在报告 `integrity` 与逐臂 `effect.descriptive` 中体现。
- 测试：`rule-ablation.test.ts` 覆盖 schema、身份、ruleRef 不存在/多义、remove/revise 的 parent/derived 谱系与 `computePlanId`、无实质差异、同 seed/seat 配对、seed 簇 bootstrap 与符号单位、簇 CI 宽度/覆盖 sanity、Bonferroni 分母、零信息与报告边界；`cli/run-plan-rule-ablation.test.ts` 覆盖参数解析、dry-run（runner 零调用）、身份/不存在/多义/无差异 fail-fast（runner 零调用）、同 seed 配对、校正分母在臂 not-run 时不缩小、缺失 `perGame`、全零差、deriveVersion 缺失/不一致、臂 planId/seatPairs 反例与基线身份反例。
- 文档：`docs/contracts/gi-agent-cli.md` 增 `plan:rule-ablation` 契约节；`scripts/docs/cli-help-routes.json` 与生成物 `docs/cli-help.md` 同步；`packages/gi-agent/docs/oracle-free-harness-metrics.md` 的消融节增一行与新设施的分工说明。

## Alternatives considered

- **扩展 `plan:ablate` 而不新增命令**：会改变它“验证 reflect verdict 的 claim”的既有语义，并让旧 `ablation-report.json` 与新候选集、新校正分母混用；因此新增独立命令，旧路径零变化。
- **用 perRuleHits 的命中局 vs 未命中局做对比**：规则命中是内生、post-treatment 标签，且该字段是决策点次数而非每局二元标记；会重蹈 G1 的问题，因此不采用。
- **实现 G1 原公式（split-half 复现率 + 全局标签置换 + 按结果筛规则）**：其区间、置换零分布与分母选择已被复核指出不成立；本轮只做直接干预下的消融估计，不实现该公式。
- **按结果挑 top-N 规则再比较**：会破坏预注册与校正分母；本设施跑全部预注册候选，按结果删减只能出现在**新的**预注册里。
- **把消融计划写成 `derivedFromPlanId = base.planId`**：`plan-lineage` 的口径是 `derivedFromPlanId` 指“定稿前的直接工作树”；直接子代没有中间树，因此省略该键，只写 `parentPlanId`，避免把谱系字段写成冗余的父亲自指。
- **一次跑大实验**：本轮只落设施与窄测试，不做真实大样本；dry-run 与 mock 批跑覆盖冻结、同种子配对、校正与缺失路径。

## Consequences

- 读数只回答“在这套冻结的种子/座次/对手/版本下，拿掉或替换这条规则后主端点如何变化”。它不能证明规则普遍有效，也不能替代 `plan:gate` / `plan:arena` 的强度判定。
- 同 seed 配对只让开局段与座次表对齐；两侧决策一旦分叉，骰流消费次数不同，整局事件不会逐点对齐。报告不得把配对差写成逐事件因果。`seatPairs=true` 的同 seed 两侧不是独立样本，按 seed 簇统计；`alternateFirstPlayer` 才按 `(seed, planSide)` 独立对。
- 多重比较分母恒为预注册规则数。某条候选 not-run 时读数缺失，但校正不会因此放松；这会让“坏候选被丢掉后门槛变低”的路径不可用，也让报告更保守。
- 旧 `plan:ablate` 的命令行、产物字段与判据未改；旧 `output/` 未重跑、未改写。新设施的产物只落在自己的 `--out`。
- 若需要跨代或跨模型结论，必须另开预注册（新候选集/新种子阶梯），不能复用同一份结果改端点或删规则。
