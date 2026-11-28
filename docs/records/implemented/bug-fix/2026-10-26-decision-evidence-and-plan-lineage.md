# Agent Note: 决策证据可读性与计划谱系字段

Status: implemented — 决策点可复核本人骰面/手牌与实际换牌，谱系字段区分已发布父代与直接工作树。

## Problem

两层 portfolio 实测（`packages/gi-agent/output/portfolio-repair-20261026/ANALYSIS.md`）暴露三类读数与身份问题。

其一，逐决策点证据不可读。`stateSignature` 被当成整体损失投影，复核者无法直接读出决策时刻的骰子种类与手牌构成；mulligan 的实际换出/换入不在 switchHands 条目上，无法核对计划请求与实际执行。

其二，覆盖率把没有选择空间的 chooseActive 点计入分母。`candidateCount <= 1` 的换人点没有可选对象，规则不可能参与，却压低 coverage 的可比性。

其三，谱系只有一个 `parentPlanId`，而 portfolio 多轮 patch 把它写成**直接工作树**（无文件承载）。沿父链走一跳就落到不存在的中间树上，无法回到上一代已发布计划。

## Decision

逐决策点增加两组增量可选键。`decisionView` 记决策侧本人的骰面短名、手牌 definitionId 与对手的骰数/手牌数；`mulligan` 把换牌事件按事件序回写到起手 switchHands 条目，并给出与 `chosen.removedDefIds` 的逐副本多重集比较。两者只写赛后 trace，不进入实时决策输入，也不参与签名。新增 `plan:decision-evidence` 导出命令，统一新旧产物的解码口径。

覆盖率拆成两个读数。`coverage` 与 `fallbackRate` 的公式不变；`coverageAllDecisions` 恒写；新增 `choiceCoverage`，分母在 `coverage` 基础上再减去 `noDecisionSpace`（仅 `candidateCount <= 1` 且非兜底的 chooseActive 点）。批级 `avgChoiceCoverage` 只对带数值的局取均值并给出贡献局数。

谱系拆成两个字段。`parentPlanId` 恒指上一代已发布计划；`derivedFromPlanId` 增量可选，指定稿前的直接工作树。两者与 `planId` / `createdAt` / `sampling` 一样不参与 `computePlanId`。patch 合并模块只写 `derivedFromPlanId`，并在结果里返回本次实际触及的层；reflect 结束时由 `plan-lineage.ts` 统一按「上一代文件 vs 直接工作树」写两个键。未触及的层原样写回。

## 技术细节

可见性以引擎 `exposeState(side, state)` 为唯一来源：本人骰面与手牌完整，对手骰面为 UNSPECIFIED、手牌 definitionId 为 0，因此对手只落数量。旧产物没有 `decisionView` 时从 `stateSignature` 的本人行解码；没有 `mulligan` 时从**下一条**条目的 `infoFlow` 取 reason=switch 的 move；解不出时返回无读数，不用后续 action 快照补写。

`noDecisionSpace` 的判据单一实现为 `trace.ts` 的 `isNoDecisionSpace`，只覆盖 chooseActive；switchHands 与 rerollDice 的候选数是手牌张数/骰子枚数，action 不推广。`choiceCoverage` 分母为 0 时写 null，避免与「规则全没匹配」混淆。

谱系的三个分支：首代起草写 `parentPlanId = null` 且无 derivedFrom；单轮直接修订只写父代；多轮修订写父代 + 直接工作树。写入文件的内容与上一代逐内容相同（planId 相同）时继承上一代谱系，不写指向自己的父链；旧产物中的自指父链在继承时归一为 null，既有文件不改写。

## Alternatives considered

只提供 state log 解码器，不增加 trace 键。否决：rerollDice 与起手 chooseActive 在 state log 中没有对应暂停点（实测 6 个 reroll 条目按签名匹配 0/6），lean trace 也没有内嵌签名，这类点仍不可读。

把换牌证据从下一条条目的 infoFlow 事后回填到 switchHands 条目，不新增条目键。否决：这只是导出层的重排，新的 lean 产物与不保留 infoFlow 的消费路径仍会丢证据；记录在条目上才能与 seq 稳定关联。

把没有选择空间的点直接计入 coverage 的剔除集合，不新增分母口径。否决：`coverage` 的历史值要跨代可比，改变它会制造不可对账的断点；并列一个 `choiceCoverage` 才能同时保留两套读数。

把每个中间工作树都写入文件，让 `parentPlanId` 一跳可达。否决：中间树数量随 patch 数增长，文件生命周期与 manifest 代际混在一起；transcript 已能对上中间树的 planId，不需要把每个中间态当发布物保存。

沿用单个 `parentPlanId` 并在谱系说明里注明「可能是工作树」。否决：字段语义随路径漂移，消费方无法区分「上一代文件」与「无文件中间树」；两个字段各自单义。

## Consequences

旧 trace 可读：action 与起手 switchHands 的本人骰面/手牌可从签名解码，mulligan 可从下一条 infoFlow 解码；rerollDice 只能读签名，不能与 state log 交叉验证，导出文本显式标注来源。

新 trace 的这两组键不改变执行行为与计划内容；`coverage` / `fallbackRate` 的旧值不变，新增读数只在消费端展示。旧 summary 没有 `avgChoiceCoverage` 时，reflect 战斗统计段不增加该行。

`computePlanId` 的剔除集合增加 `derivedFromPlanId`，旧文件的声明 planId 与重算值不受影响（该键原本不存在于旧文件）。portfolio 的未触及层不再被重算 planId 或写自指父链，manifest 中该层 id 跨代保持稳定。

本批只影响之后写出的新一代文件，不回头改写既有计划。本批之前生成的 r1 计划仍保留旧的父链（指向没有文件承载的中间树）；要得到两个字段的新口径，需要在新一轮 reflect 中写出下一代。

首代产物也由管线托管。`plan:author` 与 `plan:compose` 收尾调用 `applyFirstGenerationLineage`：`parentPlanId = null`、不写 `derivedFromPlanId`，模型在 draft/final 里自写的两个键被显式清除。General→Single 的跨层生成关系由 portfolio 的 `generalId` / routing / manifest 表达，不使用谱系字段。中间 patch 合并不写谱系字段；reflect 仍按上一代发布物与直接工作树写。
