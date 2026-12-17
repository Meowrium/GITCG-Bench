# Agent Note: 编号轴与旧名映射决议

Status: proposed —— F12 命名与映射决议；只修订文档，代码值、CLI 参数和产物 schema 不变

## Problem

仓内同时存在四组层级编号：`experiment-tier` 的 T0–T3、启发式编辑备忘的 T1–T4、opening-probe 的 L0–L2，以及因果能力评估的 C1–C8 与 E0–E3。它们都使用短字母加数字，但判定对象不同，裸写 T1、L1 或 E1 无法确定含义。

C7/C8 设计又产生了两个同类冲突：编辑实验曾用 E0–E3 表示编辑臂，与因果评估的证据预算重名；查询验证臂使用 A0–A6，也需要与编辑臂区分。若不处理，即使四套原始编号各自不变，新文档仍会制造新的歧义。

依赖任务提供了两条必须保留的边界：

- 成本层级已有执行代码与产物值，不能为了文档整洁修改 CLI 参数或既有 JSON。
- 编辑作用域与因果能力是不同研究对象。A2DEPT 的组件级/系统级只能说明编辑 diff 的范围，不能换算成因果操作、证据预算或实验成本。

## Decision

### 编号轴的规范名称

每篇文档首次引用必须使用下表的完整名称。短名只允许在同一文档已经定义、且所在列或行标题标明编号轴时使用。

| 编号轴 | 规范名称与取值 | 判定对象 | 旧名处理 |
|---|---|---|---|
| 实验成本 | `CostTier.T0 / T1 / T2 / T3` | 静态检查、候选验证、跨对手确认、跨模型复现所需的成本与前置条件 | 现有 `experiment-tier`、`--tier` 和产物值 T0–T3 原样保留 |
| 编辑作用域 | `EditScope.T1:leaf / T2:rule / T3:unit / T4:package` | 合并后叶级 diff 的最大允许范围 | 备忘录 T1–T4 作为旧名映射，不与成本层级换算 |
| opening 处理阶段 | `OpeningStage.L0:describe / L1:probe / L2:inject` | 单队列描述、同种子配对探测、reflect 只读注入三个处理阶段 | opening-probe L0–L2 作为旧名映射，不表示能力或成本 |
| 因果操作 | `CausalOp.C1–C8` | 层级识别、形式化、干预、反事实、归因、可识别性、校准、主动取证 | 原 C1–C8 可作为同表简写 |
| 证据预算 | `EvidenceBudget.E0–E3` | 裸 digest、关联证据、干预读数、反事实基准四档输入 | 原 E0–E3 可作为同表简写 |
| 编辑实验臂 | `EditArm.A0:full-text / A1:typed-patch / A2:scoped-ir / A3:compiled-controller` | 编辑表示与控制层的四种实验配置 | C7 设计旧 E0–E3 全部改名，不与证据预算共存 |
| 查询实验臂 | `QueryArm.A0:modules / A1:readonly-ast / A2:analysis / A3:ledger / A4:budgets / A5:guarded-readonly / A6:guarded-rollout` | 证据查询能力的七种累积配置 | C8 设计的 A0–A6 增加轴前缀 |

`CausalOp` 与 `EvidenceBudget` 可以组成能力剖面，但不合成一个分数。`EditScope` 与 `CostTier` 可以出现在同一任务上，但各自独立报告。`OpeningStage.L2:inject` 只是证据呈现位置，既不高于 `OpeningStage.L1:probe` 的判定强度，也不构成强度证据。

### 旧名映射

旧名映射只解决“读到历史文档时如何解释”，不建立跨轴等号。

| 旧名 | 现行解释 | 保留边界 |
|---|---|---|
| `experiment-tier` 的 T0–T3 | `CostTier.T0–T3` | CLI 与产物字面值不变 |
| 备忘录 T1 常量与阈值 | `EditScope.T1:leaf` | 新定义明确为一条规则内的一个行为叶 |
| 备忘录 T2 单条规则 | `EditScope.T2:rule` | 含整条规则的增删改 |
| 备忘录 T3 规则组 | `EditScope.T3:unit` | 明确为一个结构单元，也可对应 phase、intent、opening 节、顶层段或 fallback |
| 备忘录 T4 树的分解方式 | `EditScope.T4:package` | 跨单元、跨层或整树改动按整包处理 |
| opening-probe L0/L1/L2 | `OpeningStage.L0:describe / L1:probe / L2:inject` | 仍是处理阶段，不改探测判据 |
| 能力阶梯 C1–C8 | `CausalOp.C1–C8` | 操作类型，不是编辑范围 |
| 能力阶梯 E0–E3 | `EvidenceBudget.E0–E3` | 输入证据档位，不是实验臂 |
| C7 设计 E0/E1/E2/E3 | `EditArm.A0/A1/A2/A3` | 本次消除的新冲突 |
| C8 设计 A0–A6 | `QueryArm.A0–A6` | 与 `EditArm` 分开引用 |

以下写法一律禁止：`CostTier.T1 = EditScope.T1:leaf`、`OpeningStage.L1 = EvidenceBudget.E1`、`EditArm.A0 = EvidenceBudget.E0`、`CausalOp.C3 = EditScope.T3:unit`。需要比较时必须写成二维坐标，例如“`EditScope.T3:unit` 任务在 `CostTier.T1` 预算下执行”，不得压成“T3/T1”。

### 文档与代码的使用规则

1. 新文档、表格标题和跨文档引用使用完整轴名。历史文档首次修订时补全首名，旧系列可在同一表内保留简写。
2. 代码值、CLI 参数、产物字段与已有测试参照值不因本决议修改。特别是 `--tier T3` 仍是合法输入，不能改成 `--tier CostTier.T3`。
3. 新运行时标识若需要承载轴名，使用字符串域或独立类型，例如 `EditScope`，不复用现有 `ExperimentTier` 枚举。该要求只约束未来实现，本任务不写代码。
4. 旧名映射是阅读辅助，不是迁移计划。历史记录保留原文时，以本文和[同名异义消歧与版本口径](../../../terminology-disambiguation.md)解释。
5. Pearl 的 rung 1/2/3、cf-plan 的探针 L1/L2/L3 和文档分层 L0–L9 继续保留各自文档前缀，不与 opening 的 L 编号合并。

## Alternatives considered

- **把四套编号合成一条等级**：成本、diff 范围、处理阶段、因果操作与证据预算没有共同的全序关系，合并会制造虚假等价，因此拒绝。
- **把所有代码和产物值也改成完整前缀**：这会破坏既有配置、产物读取和测试参照值，而消歧不需要这种兼容性成本，因此拒绝。
- **只保留“引用必须带文档前缀”的旧规则**：该规则无法解决同一篇新设计同时出现编辑臂与证据预算的问题，因此增加轴名而不是继续裸写。
- **给所有历史 L 编号统一改名**：cf-plan、Pearl、文档分层和 opening 的含义不同，统一改名会扩大改动且没有新增判定信息，因此只明确 opening 的映射，其余保留文档域。
- **把备忘录 T3/T4 与成本 T3 或因果 rung 3 对齐**：三者分别描述结构范围、实验投入和因果操作，不能对齐，因此拒绝。

## Consequences

本次同步修订以下文档：

- `packages/gitcg-theory/paper-scout/analysis/2026-11-05-llm-heuristic-levels-memo.md`：备忘录 T1–T4 改为 `EditScope` 四级，并与 C7 的 diff 判据对齐。
- `docs/records/proposed/architecture/2026-11-03-strategy-discovery-pipeline.md`：成本层级改为 `CostTier`，保留 CLI 字面值。
- `docs/records/proposed/testing/2026-09-21-causal-capability-ladder.md`：首名与两轴标题改为 `CausalOp` / `EvidenceBudget`，保留表内旧系列。
- `docs/records/proposed/testing/2026-09-19-counterfactual-causal-eval.md`：术语定义改为两条显式编号轴。
- `docs/records/proposed/architecture/2026-11-08-controlled-editing-and-evidence-query.md`：编辑臂由 E0–E3 改为 `EditArm.A0–A3`，查询臂改为 `QueryArm.A0–A6`，编辑范围改为 `EditScope`。
- `docs/records/implemented/bug-fix/2026-09-21-count-fix-batches.md` 与 `docs/contracts/gi-agent-cli.md`：opening 三阶段改为 `OpeningStage`，探测与注入行为不变。
- `docs/terminology-disambiguation.md`：写入跨文档首写规则与本记录链接；`docs/terminology-zh.md` 同步能力阶梯的中文名称。

未解决边界：本决议不逐一改写所有历史文档的裸编号，也不修改源码注释。cf-plan 探针 L1/L2/L3 与其他历史 L 编号仍需文档前缀；若未来修订这些文档，应沿用“先定义轴、再用同表简写”的方式处理。

本任务未修改 `experiment-tier.ts`、opening-probe 实现、CLI 参数、产物 schema 或 central backlog，未运行对局或产生实验读数。
