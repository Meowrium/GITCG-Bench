# 封闭表达式组件：现有设施与整合设计

> 本文是供实现与架构复核使用的设计文档。第 2、3 节描述既有源码；封闭表达式核心已在 [expression/index.ts](../src/runtime/plan-oneshot/expression/index.ts) 实现，PlanMetric、统计报告 CLI、边界 sidecar 和 `plan:reflect` 接入仍属后续方案。自主中间指标的实验背景见 [character-design-plan.md](./character-design-plan.md)，本文只定义表达式组件。

## 1. 目标与范围

组件的目标是让 LLM 用 JSON 数据表达可校验、可复现的布尔条件和数值指标，同时禁止任意代码执行、任意对象访问和隐式缺失值替换。

首版服务 `PlanMetricV1.expression`，复用现有 GamePlan 字段与开局机制端点，并读取 GamePlanV2 的意图与脚本状态。首版不替换 `WhenConditionV1`、`then.scoreWeights`、GamePlanV1/V2、核心实体查询或卡牌 builder DSL，也不改变 `planId`、提示词、对局行为和已有报告。

组件分为三层：

1. 数据层：`PlanExprV1`，一棵带判别字段 `kind` 的 JSON 抽象语法树（AST）。
2. 校验与求值层：静态类型检查、结构限制、同步解释执行和 `unavailable` 结果。
3. 读取适配层：把 `resolvePlanField` 与 `openingEndpointValueOf` 注入求值器，不让求值器直接读取文件、引擎或全局对象。

## 2. 现有表达式设施

### 2.1 设施与复用结论

| 设施 | 当前职责 | 对本方案的可复用部分 | 不复用的部分及原因 |
|---|---|---|---|
| GamePlan `when` | 玩家视角下的布尔条件 | `WhenConditionV1` 类型、`evaluateWhenAll`、`evaluateWhenAny`、动态字段引用 | 把字段不可读统一转成 false 的行为不适合指标覆盖统计 |
| GamePlanV2 intent / script | 管理意图转移、局部规则、有序动作序列和每层运行状态 | all / any 两种条件模式、`IntentSlotState`、每层 `slotKey`、执行与回放共用的 `stepIntent` | 单个 trace 只保留判定层视图，不能还原另一层完整状态；指标求值不得再次推进状态机 |
| GamePlan 字段表 | 从 `PlanFieldContext` 读取角色、骰子、手牌、公开实体、威胁估计和历史计数 | `isKnownPlanField`、`resolvePlanField`、`PlanFieldContext` | 不允许新增任意字符串路径；字段仍须逐个注册 |
| `then.scoreWeights` | 对同一条规则下的候选动作计算加权分 | 封闭特征表、有限权重、`TieBreakBreakdown` 的逐项分解形式 | 特征读取依赖 RPC 候选，不是通用局面表达式，首版不改写它 |
| `OpeningEndpointKey` | 读取开局与早期机制事实 | `isOpeningEndpointKey`、`openingEndpointValueOf`、null 表示不可读 | 不把整份 `OpeningOutcomeRow` 暴露给表达式 |
| 核心 S-Expr 与 fluent query | 筛选、排序并返回实体 | AST、封闭算子文法和类型推断的设计参考 | 返回实体而非全局标量；读取原始 `GameState`；私有求值器使用 `new Function`；`fn` 可执行任意 JavaScript |
| 旧版字符串 query | 用自然语言式字符串筛选实体 | 无 | 是另一套实体查询，不支持玩家视角转换，也不是数值指标语言 |
| 卡牌 builder DSL | 在可信 TypeScript 源码中定义卡牌行为 | 只把卡面静态事实作为字段或端点的上游数据 | 是源码 API，不是可序列化、可审查的 LLM 输入格式 |
| `chance` 树 | 对显式随机分支计算精确期望值 | 封闭节点、完整校验和无环结构的设计参考 | 是带概率模型的专用算法，不并入通用表达式 AST |

### 2.2 GamePlan 条件的实际行为

[game-plan-v1.ts](../src/runtime/plan-oneshot/game-plan-v1.ts) 定义两类条件项： `{field, op, value}` 原子条件和 `{anyOf: [...]}` 析取组。外层 `when` 数组表示合取，`anyOf` 不允许嵌套。`value` 中以 `$` 开头的字符串引用另一个白名单字段，而不是任意表达式。

[fields.ts](../src/runtime/plan-oneshot/fields.ts) 的 `evaluateWhenAll` 对空数组返回 true，`evaluateWhenAny` 对空数组返回 false。原子条件的任一操作数为 `undefined` 时结果为 false。`==` 与 `!=` 会把数值字符串和布尔值按既有规则做有限类型同化；其他比较要求两侧都是数字。新组件调用旧谓词前必须单独检查字段可读性，否则无法区分“合法 false”与“无法求值”。

字段是否合法由 `isKnownPlanField` 判定，实际取值由 `resolvePlanField` 完成。[validate.ts](../src/runtime/plan-oneshot/validate.ts) 负责未知字段、算子、字面量类型、defId、tag 和实体可见变量等检查。它的 `strictFieldType` 与 `BOOLEAN_FIELD_PATTERNS` 目前是私有字段类型镜像；新组件不能从包外调用它们，也不应复制第三份类型表。

### 2.3 GamePlanV2 管线的实际行为

[game-plan-v2.ts](../src/runtime/plan-oneshot/game-plan-v2.ts) 在 GamePlanV1 上增加 `intents`。`entry_when`、`next[].condition`、局部 `rules[].when` 和 `script.steps[].checkpoint` 使用 `evaluateWhenAll`；`success_when`、`fail_when`、`interrupt_when` 使用 `evaluateWhenAny`。因此，V2 适配不能只支持 all 模式。

[intent-machine.ts](../src/runtime/plan-oneshot/intent-machine.ts) 的 `IntentSlotState` 保存 `currentIntentId`、`actionsSinceEntry`、`scriptStepIndex` 和 `scriptAborted`。`stepIntent` 在决策点执行判定、出边和多入口恢复，`resolveScriptSteps` 再处理当前脚本步，动作实际消费后才更新计数。`plan-player-io.ts` 与 `plan-replay.ts` 共用这套状态机。

portfolio 的 general 与 single 各有独立 slot，键分别为 `general` 与 `single:<label>`。[batch-runner-v2.test.ts](../src/runtime/plan-oneshot/batch-runner-v2.test.ts) 已覆盖 V2 文件装载、真实引擎批跑、intents 原样归档和 trace 归因键。单个 trace 的 `intent` 视图优先记录判定层，不能作为另一层完整运行状态的来源。

### 2.4 候选加权分的实际行为

[action-match.ts](../src/runtime/plan-oneshot/action-match.ts) 的 `candidateTieBreakBreakdown` 按 `SCORE_FEATURE_NAMES` 的固定顺序计算 `score = Σ weight × value`，并返回 `{feature, weight, value, contribution}` 项。`finiteOr` 防止非有限权重进入结果，`normalizeZero` 把 `-0` 归一为 `0`。未声明 `scoreWeights` 时仍走旧路径，这些兼容行为不属于新组件的改动范围。

本方案借用“封闭特征读取 + 固定求值顺序 + 可选分解结果”的形式，不复用 RPC 候选特征本身。`weighted-sum` 作为通用 AST 的一等节点保留这些性质，不建立第二套候选打分规则。

### 2.5 机制端点的实际行为

[opening-probe.ts](../src/runtime/plan-oneshot/opening-probe.ts) 的 `OpeningEndpointKey` 是封闭字符串集合，覆盖固定开局读数与 `skillUses`、`equipmentBefore`、`reaction`、`damage`、`combatStatus` 等通用机制端点。`openingEndpointValueOf(row, endpoint)` 返回 `number | null`，null 表示旧产物没有通用事实、对局未到窗口或其他不可读情况。

该函数适合直接作为数值读取适配器。表达式只能得到数值或 `unavailable`，不能读取 `OpeningOutcomeRow` 中可能包含原始手牌定义的其余字段。

### 2.6 核心查询的实际行为与限制

[expr_schema.ts](../../core/src/query/expr_schema.ts) 已声明数值与布尔表达式文法：常量、实体变量、`+`、`-`、`*`、`/`、`%`、`min`、`max`、比较、`and`、`or` 和 `not`。[s_expr_schema.md](../../../docs/development/query/s_expr_schema.md) 是从该配置生成的参考。

这些表达式只在 `variables` 过滤或 `orderBy` 排序中求值，作用域是单个实体的 `variables`。顶层 `runQuery` 返回实体数组，而不是全局数值，见 [runtime.ts](../../core/src/query/runtime.ts)。`Game.query` 的字符串参数走旧版查询，函数或 `IQuery` 参数走新版查询，见 [game.ts](../../core/src/game.ts)。

当前数值求值器是 `QueryRunner` 的私有实现。它根据表达式深度和运行次数选择递归解释或生成 JavaScript 源码，并通过 `new Function` 编译。`VariableSpec` 与 `OrderBySpec` 的 `fn` 分支也会经 `reviveFunction` 执行任意 JavaScript。即使只使用 `expr`，该私有类也不是可导入的安全求值接口。

[s_expr.ts](../../core/src/query/s_expr.ts) 的 `parseSExpr` 只把文本解析为通用嵌套数组；它没有把 AST 编译为 `IQuery` 的公开通道，`query/index.ts` 也未导出它。首版因此采用 JSON AST，不新增文本语法，也不把 LLM 输出交给 `new Function`。

### 2.7 玩家视角与原始状态的边界

GamePlan 字段读取依赖已经生成的 `PlanFieldContext`。玩家视角必须先由 [exposeState](../../core/src/io.ts) 生成，再构造该上下文；新组件不接收原始 `GameState`，避免绕过信息隔离。

核心查询直接读取原始状态，并不执行 `exposeState`。因此，首版不提供 `runQuery` 节点，也不提供任意实体变量读取节点。需要新增公开事实时，应在 `fields.ts` 注册受限字段，而不是把实体对象交给表达式。

## 3. 数据模型

### 3.1 顶层结构

`PlanExprV1` 只包含表达式及其版本标识。指标切片、视角、计划身份和种子信息由 `PlanMetricV1` 或调用方保存，不混入表达式。

```ts
interface PlanExprV1 {
  schema: "plan-expr/1"
  expression: PlanExprNode
}

type PlanExprType = "number" | "boolean" | "string"
type PlanExprValue = number | boolean | string
type PlanIntentExprPath = "active" | "activeId" | "actionsSinceEntry" | "scriptStepIndex" | "scriptAborted"
```

下列类型是结构示意，不是当前可导入的 API：

```ts
type PlanExprNode =
  | { kind: "literal"; value: PlanExprValue }
  | { kind: "field"; field: string }
  | { kind: "mechanic"; endpoint: OpeningEndpointKey }
  | { kind: "legacy-when"; when?: WhenConditionV1[]; mode?: "all" | "any" }
  | { kind: "intent"; path: PlanIntentExprPath }
  | { kind: "intent-is"; intentId: string }
  | { kind: "if"; condition: PlanExprNode; then: PlanExprNode; else: PlanExprNode }
  | { kind: "not"; operand: PlanExprNode }
  | { kind: "and" | "or"; operands: PlanExprNode[] }
  | { kind: "compare"; op: PlanConditionOp; left: PlanExprNode; right: PlanExprNode }
  | { kind: "add" | "multiply" | "min" | "max"; operands: PlanExprNode[] }
  | { kind: "subtract" | "divide" | "mod"; left: PlanExprNode; right: PlanExprNode }
  | { kind: "negate" | "reciprocal" | "abs"; operand: PlanExprNode }
  | { kind: "clamp"; value: PlanExprNode; min: PlanExprNode; max: PlanExprNode }
  | { kind: "indicator"; condition: PlanExprNode }
  | { kind: "weighted-sum"; terms: { weight: number; value: PlanExprNode }[] }
```

`indicator` 把布尔输入转换为 1 或 0。`if` 是唯一的分支节点：先求 condition，再只求值选中的分支；then 与 else 必须具有相同静态类型。`weighted-sum` 是一等数值节点，按 terms 数组顺序累加并直接产出逐项分解，不展开为其他节点。首版不提供变量赋值、循环、数组、自定义函数、异步调用、随机数、日期、环境变量和模块导入。

### 3.2 节点行为

| 节点 | 输入与输出 | 复用方式 |
|---|---|---|
| `literal` | 输出字面量原类型；数字必须有限 | 无 |
| `field` | 输出字段注册类型 | 调用 `resolvePlanField`；`undefined` 转为 `unavailable` |
| `mechanic` | 输出 number | 调用 `openingEndpointValueOf`；null 转为 `unavailable`；指标场景拒绝 `winner` 与越界窗口 |
| `legacy-when` | 输出 boolean | 先检查所有引用字段可读；`mode=all` 调用 `evaluateWhenAll`，`mode=any` 调用 `evaluateWhenAny`，默认 all |
| `intent` | 输出 V2 状态值 | 读取指定层的只读 `IntentSlotState`；V1、缺少层上下文或缺少快照时不可读 |
| `intent-is` | 输出 boolean | 当前意图 id 等于非空 `intentId` 时为 true；无活跃意图时合法返回 false，缺少 V2 快照时不可读 |
| `if` | condition 为 boolean，then / else 类型一致 | 先算 condition，再只求值选中的分支；未选分支的错误不传播 |
| `not` | boolean → boolean | 新解释器 |
| `and` / `or` | boolean[] → boolean | 新 AST 强制至少一个操作数；空数组兼容行为仅留在 `legacy-when` |
| `compare` | 两个同类型输入 → boolean | `==`、`!=` 支持三种类型，其余算子只支持 number |
| `add` / `multiply` | number[] → number | 新解释器；至少一个操作数 |
| `min` / `max` | number[] → number | 新解释器；至少一个操作数，避免空集产生非有限值 |
| `subtract` / `divide` / `mod` | number × number → number | 新解释器；除数或模数为 0 时不可读 |
| `negate` / `reciprocal` | number → number | 新解释器；倒数分母为 0 时不可读 |
| `abs` | number → number | 新解释器；返回绝对值 |
| `clamp` | value、min、max 均为 number | 新解释器；min > max 时不可读，否则把 value 限制在闭区间 [min, max] |
| `indicator` | boolean → number | 仅做 true → 1、false → 0 |
| `weighted-sum` | 至少一个 number 子项与有限权重 → number | 一等求值节点；按 terms 顺序计算并保留 `{weight, value, contribution}` |

`legacy-when` 是兼容现有计划条件的节点，不是推荐的新复合表达式写法。新的逻辑组合应使用 `and`、`or`、`not` 和 `compare`，以便静态类型检查覆盖整个 AST。`intent.path=active` 返回是否有活跃意图；`activeId` 返回当前意图 id；`actionsSinceEntry` 返回当前进入周期内已消费动作数；`scriptStepIndex` 与 `scriptAborted` 返回脚本游标和作废状态。除 `active` 外，没有活跃意图时这些读取都不可读；脚本字段还要求当前意图声明了 script。需要“无活跃意图即 false”的判断时使用 `intent-is`，而不是比较 `activeId`。

`and` / `or` 仍按数组顺序求值全部操作数，不提供分支跳过。需要保护可能不可读的右侧值时，必须使用 `if`：condition 不可读时返回该错误；condition 可读时只求值 then 或 else 之一。角色存活、意图激活和分母非零等保护条件因此可以安全回退到字面量 0 或 false。

## 4. 校验与类型系统

### 4.1 校验分两步

第一步校验未知 JSON 的形状、节点键、节点数量、常量、字段名和端点名；第二步推导每个节点的静态类型并检查算子约束。任何输入都返回结构化问题清单，不在校验阶段抛出异常。

```ts
interface PlanExprValidationOptions {
  forbidWinner: boolean
  maxMechanicRound?: number
  planVersion?: "GamePlanV1" | "GamePlanV2"
  layer?: "general" | `single:${string}` | ""
}

interface PlanExprIssue {
  path: string
  code: string
  message: string
}

interface PlanExprValidation {
  issues: PlanExprIssue[]
  typedExpression?: { node: PlanExprNode; type: PlanExprType }
  normalizedExpression?: PlanExprNode
}
```

字段检查使用 `isKnownPlanField`。字段类型需要先从 `validate.ts` 的私有 `strictFieldType` 与 `BOOLEAN_FIELD_PATTERNS` 提炼到 `fields.ts`，形成公开只读接口，再让旧校验器和新组件共同调用。提炼时必须保持旧校验结果不变。

机制端点检查使用 `isOpeningEndpointKey`。`validatePlanExpr(input, options)` 必须显式接收 `forbidWinner: boolean` 与可选 `maxMechanicRound: number`：`forbidWinner=true` 时拒绝终局端点 `winner`；给出 `maxMechanicRound` 时，拒绝任何读取回合晚于该值的机制端点。该限制在校验阶段执行，不依赖外层调用方另行检查。

`maxMechanicRound` 必须是正整数；`forbidWinner` 必须显式给出布尔值，非法选项同样返回 `invalid-option` issue，不抛异常。`equipmentBefore` 的 `beforeRound <= 1` 没有可读窗口，直接以 `invalid-mechanic-window` 拒收。`OpeningEndpointKey` 的固定端点使用显式回合映射；通用端点按语法解析，`skillUses` / `reaction` / `damage` 取窗口末回合，`equipmentBefore` 取 `beforeRound - 1`，`combatStatus` 取声明回合。映射实现与 `opening-probe.ts` 的 `openingEndpointLastRoundOf` 共用，不能在校验器里另写一套不一致的窗口解释。

涉及牌组、角色、技能、卡牌和反应引用的进一步检查复用 `OpeningMechanicSpec` 与现有计划校验；AST 校验器不自行猜测 defId 是否合法。

### 4.2 类型规则

数值算子只接受 number。`and`、`or`、`not` 只接受 boolean，且 `and` / `or` 的 `operands.length` 必须至少为 1。`indicator` 只接受 boolean。`if.condition` 只接受 boolean，then 与 else 必须类型一致。`weighted-sum` 的每个子项只接受 number，`terms.length` 必须至少为 1。`clamp` 的三个输入都只接受 number。

`==` 与 `!=` 要求两侧静态类型相同；`<`、`<=`、`>`、`>=` 只接受 number。字符串没有大小比较和算术运算。首版不复制旧 `when` 的数字字符串或布尔数字同化规则；新 AST 使用严格类型，避免同一字面量在不同节点中具有不同含义。

`field` 节点的类型来自统一字段类型接口，`mechanic` 固定为 number，`legacy-when` 与 `intent-is` 固定为 boolean。`intent.active` 与 `intent.scriptAborted` 为 boolean，`intent.activeId` 为 string，其余 intent 数值路径为 number。运行时仍核对实际值类型，防止旧产物、手工构造上下文或未来字段注册变化绕过静态声明。

V1 在校验阶段拒绝 `intent` 与 `intent-is`。`intents` 为空的 V2 计划由快照构造器返回 undefined，求值得到 `intent-context-unavailable`。V2 portfolio 在校验时必须提供指标所属层；缺少该信息不能默认读取 general 或判定层。

### 4.3 结构与资源限制

首版采用以下提案常量，复核后可以调整，但必须写入代码与测试，不能只在提示词中声明：

| 常量 | 提案值 | 作用 |
|---|---:|---|
| `MAX_EXPR_DEPTH` | 16 | 限制递归深度 |
| `MAX_EXPR_NODES` | 128 | 限制校验时的 AST 节点数与单次求值的节点访问量 |
| `MAX_WEIGHTED_TERMS` | 32 | 限制加权和项数 |
| `MAX_EXPR_JSON_BYTES` | 16384 | 限制 UTF-8 JSON 输入大小 |

所有计数包含子节点，`weighted-sum` 不展开，因此不存在展开后绕过节点限制的路径。校验阶段超过任一限制即拒收；绕过校验直接求值时，深度或访问节点超限返回 `evaluation-limit-exceeded`。规范化直接接收未校验输入时，深度、节点数或非有限数超限抛出 `RangeError`，不静默转成 null。首版保持 128；只有真实三角色聚合表达式证明预算不足时，才另行复核是否调整为 256。

## 5. 求值与不可读结果

### 5.1 返回类型

求值不直接抛出普通数据错误，也不把不可读值补成 0、false、空字符串或 null。

```ts
type PlanExprResult =
  | { status: "ok"; perspective: "player" | "omniscient"; transferable: boolean; type: PlanExprType; value: PlanExprValue }
  | { status: "unavailable"; perspective: "player" | "omniscient"; transferable: boolean; reason: PlanExprUnavailableReason; path: string }

type PlanExprUnavailableReason =
  | "field-unavailable"
  | "mechanic-unavailable"
  | "runtime-type-mismatch"
  | "zero-divisor"
  | "non-finite-result"
  | "invalid-clamp-range"
  | "evaluation-limit-exceeded"
  | "intent-context-unavailable"
  | "intent-inactive"
  | "script-undeclared"
```

调用方将 `unavailable` 映射为指标记录中的 `status=unavailable`，同时保存 reason 和 AST path。`transferable` 在玩家视角为 true，全知视角为 false；`playerPerspectiveResultOf` 同时检查 `perspective="player"` 与 `transferable=true`，全知结果不得进入玩家视角计划或 `engine-only` 反思。

静态校验失败属于拒绝输入，不进入逐局求值。若调用方绕过校验直接传入畸形 AST，未知 kind、缺键或成员类型不符统一返回 `runtime-type-mismatch`，诊断中的 kind 记为 `unknown`，不伪报为合法节点；深度或节点数超限返回 `evaluation-limit-exceeded`。

### 5.2 运算顺序与传播规则

求值按 AST 数组顺序同步执行，不依赖 Promise、缓存中的外部状态或当前时间。除 `if` 外，所有操作数都先求值，再执行当前节点。任一子节点为 `unavailable` 时，当前节点直接传播最左侧的不可读结果，不用其他分支的真值掩盖缺失数据。`if` 先求 condition；condition 不可读时传播该错误，condition 可读时只求值选中的分支，未选分支不执行也不传播错误。

每次数值运算后检查结果必须是有限数。除法、倒数和取模先检查零分母。`clamp` 先检查 min ≤ max，否则返回 `invalid-clamp-range`。浮点溢出、NaN 和 Infinity 都返回 `non-finite-result`，不得进入报告、排序或哈希输入。

### 5.3 旧谓词的特殊处理

`legacy-when` 先遍历原子条件及 `$field` 引用，通过字段读取器确认每个值都不是 `undefined`。全部可读后按 `mode` 调用 `evaluateWhenAll` 或 `evaluateWhenAny`，保留旧条件的空数组、析取和有限类型同化行为。默认 `mode=all`；V2 的 success / fail / interrupt 判定使用 `mode=any`。

任一字段不可读时返回 `field-unavailable`，不调用旧谓词。这样，`legacy-when` 可以继续表达现有 GamePlan 条件，同时满足指标覆盖统计对缺失数据的要求。

## 6. 读取适配器

### 6.1 求值上下文

求值器只依赖三个只读函数和必填视角字段，不直接依赖引擎、文件系统或具体产物格式。

```ts
interface PlanIntentExprActive {
  id: string
  hasScript: boolean
}

interface PlanIntentExprSnapshot {
  layer: "general" | `single:${string}` | ""
  slot: IntentSlotState
  activeIntent: PlanIntentExprActive | null
}

interface PlanExprFieldView {
  readonly perspective: "player" | "omniscient"
  readonly context: PlanFieldContext
}

interface PlanExprContext {
  readonly perspective: "player" | "omniscient"
  readField(field: string): PlanExprValue | undefined
  readMechanic(endpoint: OpeningEndpointKey): number | null
  readIntent?(): PlanIntentExprSnapshot | undefined
  readonly fieldContext?: PlanFieldContext
  readonly intentLayer?: "general" | `single:${string}` | ""
}
```

`createPlanFieldReader(ctx: PlanFieldContext)` 调用 `resolvePlanField(field, ctx)`。`createPlayerFieldView` 接收玩家视角 `PbViewState` 并检查对手骰面、对手手牌定义和牌堆的脱敏形态，原始 `GameState` 形态直接拒绝；`createOmniscientFieldView` 只接收调用方已构造的 `PlanFieldContext`，不接收原始 `GameState`。`createPlanExprContext` 接收 `fieldView` 并从它派生 `perspective`，与显式值不一致时抛出 `PlanExprContextError`，不再允许独立传入互相矛盾的字段上下文与视角。没有 `fieldView` 的纯字面量场景仍可显式给 perspective。

调用方负责提供回合内历史计数、公开牌表和卡面数据；组件不补全这些上下文。`fieldContext` 仅用于把旧谓词所需的 `PlanFieldContext` 传给 `evaluateWhenAll/Any`，缺失时 `legacy-when` 不可读。`intentLayer` 用于声明当前求值层：提供 intent 快照时必须同时给出，否则上下文构造抛出 `PlanExprContextError`；直接手搓上下文缺层或层不一致时返回 `intent-context-unavailable`。快照自身层键非法则返回 `runtime-type-mismatch`。

求值结果、诊断和详细结果都透传 `perspective` 与 `transferable`；玩家视角计划与 `engine-only` 反思的读取层必须拒绝 `perspective="omniscient"` 或 `transferable=false` 的结果。

`createOpeningMechanicReader(row: OpeningOutcomeRow)` 调用 `openingEndpointValueOf(row, endpoint)`。调用方负责从状态日志构造 row，组件不解析 `game_state_log.json`。

`createIntentReader(snapshot)` 返回 V2 的只读快照，包含层标识、slot 的冻结副本和 `{id, hasScript}` 最小活跃意图投影，不深拷贝整份计划。`active` 只读取 `slot.currentIntentId !== null`；其他 intent 路径要求活跃意图存在，脚本路径要求 `activeIntent.hasScript === true`。`intent-is` 直接比较当前 id，无活跃意图时返回 false。缺少读取器、层标识或快照时返回 `intent-context-unavailable`，其他 intent 路径没有活跃意图时返回 `intent-inactive`，未声明脚本时返回 `script-undeclared`。多层快照集合使用冻结数组，不使用运行时可变 Map。

如果某个调用场景只支持字段而不支持机制端点，对应读取器返回 `undefined` 或 null，统一形成不可读结果，不伪造另一套默认行为。

### 6.2 视角与时间点

决策点求值使用当时的 `PlanFieldContext`。回合末求值使用 `phase === "end"` 暂停点；回合行动开始求值使用 `phase === "action"` 暂停点。切片选择与快照对齐由指标读取层负责，不在 AST 中隐式完成。

`roundFirstMover`、flag、行动窗计数等运行期字段只有在边界 sidecar 提供真实快照时才可读。缺少 sidecar 时返回 `field-unavailable`，不得从座位、seed、后续决策或回合末 `currentTurn` 反推。

全知视角是单独的实验上下文，必须使用独立输出并标记 `transferable=false`。组件本身不因为更换读取器而改变规则，但调用方不得把全知读取结果交给玩家视角计划或 `engine-only` 反思输入。

### 6.3 GamePlanV2 适配

V2 适配复用同一 AST 与读取器，不派生 `PlanExprV2`。`PlanMetricV1` 额外保存 `planVersion` 与指标所属层；层标识在 AST 之外，避免同一表达式因写入位置不同而产生不同含义。

| 使用位置 | 求值时机 | 所需上下文 |
|---|---|---|
| `entry_when` | `stepIntent` 的多入口恢复阶段 | 当前层字段上下文与该阶段 slot；`legacy-when` 使用 all |
| `next[].condition` | `stepIntent` 的出边阶段 | 当前活跃意图、当前层字段上下文与该阶段 slot；使用 all |
| `success_when` / `fail_when` / `interrupt_when` | `stepIntent` 的判定阶段，按 max → interrupt → success → fail 的现有顺序 | 当前活跃意图与该阶段 slot；使用 any |
| 局部 `rules[].when` | A–C 步之后、规则选择之前 | A–C 步后的活跃意图与 slot；使用 all |
| `script.steps[].checkpoint` | A–C 步之后、当前脚本步解析时 | 当前活跃意图、当前游标与脚本声明；使用 all |
| 赛后指标 | 目标决策点或边界快照的只读视图 | 不再调用状态机的层上下文、字段上下文与 slot |

首版的赛后指标只读取快照，不调用 `stepIntent`、`resolveScriptSteps` 或 `noteActionConsumed`，因此不会制造额外转移、脚本事件或动作计数。若以后把新 AST 用于实时 V2 条件，必须按表中时机注入当时状态，不能先推进一次状态机再补算条件。

V2 的 script 只参与 `method=action`。`no_valid_action` 早退不解析脚本、不消费动作；指标求值同样不得补做这些操作。`kind` 与 `evidence` 是元数据，不作为执行状态读取。

执行期由 `plan-player-io.ts` 构造只读快照，回放期由 `plan-replay.ts` 在同一 `stepIntent` 调用点构造同形快照。既有 trace 只优先保留判定层视图，因此 portfolio 的双层指标需要边界 sidecar 逐层保存 `PlanFieldContext` 所需状态与 `IntentSlotState`，不能用单个 trace 的 `intent` 键替代。旧单树层键为空字符串，general 层为 `general`，single 层为 `single:<label>`。

`intent` 与 `intent-is` 只反映快照的瞬时状态。若意图已在回合中段因 success / interrupt / fail 或 max 退出，回合末快照不会保留它曾经活跃的事实。跨动作或跨回合的“曾进入”“曾完成”“曾中断”必须由 opening-probe 或 sidecar 的事件统计提供，不能从瞬时 slot 反推。

`PlanExprV1` 首版仍是单切片纯函数。`PlanMetricV1` 外层可以预留 `deltaSlices: [sliceA, sliceB]`，由指标读取层对同一表达式在两个切片分别求值后做差；该组合不进入 AST，也不要求修改表达式引擎。

## 7. 规范化、身份与诊断

### 7.1 规范化与表达式身份

规范化只做不改变行为的操作：把 `-0` 归一为 0、按键名排序对象键。`weighted-sum` 保持原节点，不展开。所有数组顺序保持不变，避免改变错误定位、逐项分解与浮点求值顺序。非有限数字的拒收发生在校验阶段；直接调用规范化时，深度、节点数或非有限数超限会抛出 `RangeError`，不会把非法值静默转成 null。

`expressionId` 建议取 `sha256(canonicalJson({schema, expression})).slice(0, 12)`。`id`、标题、理由和作者等非行为元数据不进入哈希；schema 版本与规范化 AST 进入哈希。该规则与 `planId` 的内容寻址思路一致，但二者不是同一标识，不得互相替代。

### 7.2 求值分解

求值器可以提供只读诊断结果，记录节点路径、静态类型、值或不可读原因，并透传 `perspective`。`weighted-sum` 直接按 terms 数组顺序累加，逐项产出 `{weight, value, contribution}`，总分等于各项 contribution 之和，沿用 `TieBreakBreakdown` 的可核对形式。

诊断输出只包含表达式、字段名、端点名、视角和求值结果，不序列化整个 `PlanFieldContext`、原始 `GameState` 或对手手牌实体。全知上下文的诊断输出仍按全知产物隔离。

## 8. 模块划分与兼容策略

### 8.1 核心实现文件

| 文件 | 职责 |
|---|---|
| [types.ts](../src/runtime/plan-oneshot/expression/types.ts) | AST、静态类型、求值结果、上下文与问题类型 |
| [validate.ts](../src/runtime/plan-oneshot/expression/validate.ts) | JSON 形状、节点限制、字段与端点检查、类型推导、规范化 |
| [evaluate.ts](../src/runtime/plan-oneshot/expression/evaluate.ts) | 同步递归求值、不可读传播、有限数检查、诊断结果 |
| [adapters.ts](../src/runtime/plan-oneshot/expression/adapters.ts) | `resolvePlanField` 与 `openingEndpointValueOf` 的只读适配器 |
| [v2-context.ts](../src/runtime/plan-oneshot/expression/v2-context.ts) | 从执行、回放或边界 sidecar 构造分层 `IntentSlotState` 只读快照 |
| [index.ts](../src/runtime/plan-oneshot/expression/index.ts) | 本目录的公开导出 |
| 同目录 `*.test.ts` | 校验、求值、适配、V2、公开导出与安全静态扫描测试 |

`PlanMetricV1.expression` 直接保存 `PlanExprNode`，外层指标版本由 `plan-metric/1` 标识；独立存储或复用表达式时才使用带 `schema` 的 `PlanExprV1` 外层结构。`metric-plan.ts` 负责指标元数据，`expression/` 负责表达式，二者保持单向依赖。`expression/index.ts` 还经 `plan-oneshot/index.ts` 与包入口导出，因此 AST、校验和求值接口属于 `@gi-tcg/agent` 的公开 API。

### 8.2 需要提炼的现有接口

`validate.ts` 的字段类型镜像应先提炼到 `fields.ts`，并由旧校验器与新组件共同调用。该提炼只移动声明，不改变字段白名单、字段取值、旧条件校验或旧计划内容。

`OpeningEndpointKey` 与 `openingEndpointValueOf` 保持现有实现。新增的 `openingEndpointLastRoundOf` 是固定端点与通用端点回合上界的唯一来源，并与前两者一起经 `plan-oneshot/index.ts` 导出。`candidateTieBreakBreakdown` 保持现有实现，不改成 `PlanExprV1`，避免改变旧计划的求值顺序与分数分解。

`IntentSlotState`、`PlanIntentV2`、`evaluateWhenAll` 与 `evaluateWhenAny` 保持现有实现。V2 适配只增加快照构造与读取，不修改 `stepIntent` 的转移顺序、`resolveScriptSteps` 的游标规则或动作计数规则。

### 8.3 明确不做的事项

首版不修改 `@gi-tcg/core`，不抽取 `QueryRunner` 私有表达式求值器，不导出 `parseSExpr` 作为 LLM 输入接口，不允许 `fn`，不执行 `new Function`，不提供原始实体查询节点。

首版不把现有 `WhenConditionV1` 转换为新 AST，不修改 GamePlan schema，不重算旧 `planId`，不改变提示词哈希，也不把新表达式自动注册为计划字段。复合指标若要用于实时计划条件，需要另立字段注册与求值上下文提案。

## 9. 测试与验收

### 9.1 校验测试

校验测试覆盖未知 kind、未知键、错误操作数数量、超深、超节点数、超项数、非有限常量、字段类型错误、比较两侧类型不同、非法字段、非法端点、空 `and` / `or`、空 `min` / `max` 和空 `weighted-sum`。另需覆盖 `forbidWinner`、各种固定与通用端点的 `maxMechanicRound` 边界。所有畸形 JSON 都必须返回带路径的问题清单，不得抛出异常。

字段类型提炼前后运行现有 `validate` 测试，确认旧问题文本、数量和兼容行为不发生变化。

### 9.2 求值测试

求值测试覆盖每种节点、严格比较、零分母、非有限结果、最左侧不可读传播、运行时类型不符和规范化前后的结果一致性。`if` 必须证明未选分支中的 `intent-inactive`、`field-unavailable` 和 `zero-divisor` 不会执行；condition 自身的错误仍传播。`abs`、`clamp`、`intent-is` 与无活跃意图也要覆盖。深层嵌套和超节点输入必须返回 `evaluation-limit-exceeded`，不能直接规范化时则明确抛出 `RangeError`。相同上下文与 AST 的重复求值必须返回相同结果。

`weighted-sum` 测试覆盖 terms 顺序、非空约束、逐项 `{weight, value, contribution}`、总分、有限数检查和 `-0` 归零，确保规范化不再展开节点。

`legacy-when` 至少验证四类情况：合法 true、合法 false、字段不可读、`anyOf` 与 `$field` 引用。不可读不能落成 false。

`mechanic` 至少验证数值与 null 两种情况。测试上下文使用显式桩数据，不通过读取原始对手手牌来构造结果。

### 9.3 安全与兼容测试

静态扫描新组件不得出现 `eval`、`new Function`、`reviveFunction`、`Date.now`、`Math.random`、文件系统和网络调用。测试不得要求执行 LLM 生成的 JavaScript。

`PlanMetricV1` 未启用时，现有 `plan:batch`、`plan:reflect`、计划校验和 `then.scoreWeights` 测试保持原结果。新增公开导出不得改变现有运行入口的默认行为。求值结果与诊断必须透传 `perspective` 和 `transferable`，并验证 fieldView 视角绑定、玩家视角读取层拒绝 omniscient 结果、字段类型表不可变以及多层快照集合不可变。

### 9.4 GamePlanV2 测试

V2 测试覆盖 all / any 两种 `legacy-when` 模式、空数组差异、活跃与无活跃意图、未声明 script、缺少层上下文、缺少边界快照和 portfolio 双层隔离。`active=false` 与无活跃意图时的 `intent-is=false` 都是有效读数，其他 intent 路径在无活跃意图时必须不可读。快照只反映瞬时状态，曾进入但已退出的意图不得由 slot 反推。

执行与回放测试使用同一计划、同一决策序列和同一快照，比较表达式结果与逐层 slot。活跃意图只保留 `{id, hasScript}` 最小投影，slot 与多层集合不可变。测试还要证明求值前后的 `currentIntentId`、`actionsSinceEntry`、`scriptStepIndex` 和 `scriptAborted` 完全不变，覆盖 `no_valid_action` 与 `after_exhausted=restart` 两种边界。

现有 `batch-runner-v2.test.ts`、`intent-machine.test.ts` 和 `game-plan-v2.test.ts` 继续验证原 V2 行为；新增组件测试不得把这些现有测试改写为只验证新 AST。

## 10. 复核清单

复核者应优先回答以下问题：

1. AST 是否仍有任何路径可以执行输入中的 JavaScript，或绕过 `exposeState` 读取隐藏信息？
2. `legacy-when` 的可读性预检是否覆盖 `anyOf` 与所有 `$field` 引用，并分别保持 `evaluateWhenAll` 与 `evaluateWhenAny` 的旧行为？
3. 字段类型提炼是否真正形成单一来源，而不是新增一份字段类型镜像？
4. `unavailable` 是否会贯穿算术、比较、布尔组合和统计输出，且不会被 0、false 或 null 替换？`if` 是否只求值选中分支，condition 错误是否仍传播？深度与节点数超限是否返回 `evaluation-limit-exceeded`？
5. `weighted-sum` 是否保持一等节点并按 terms 顺序生成逐项分解？规范化是否只做 `-0` 归零与对象键排序，并满足 `expressionId` 的跨进程一致性？
6. 新组件是否只依赖 `fields.ts` 与 `opening-probe.ts` 的公开读取接口，没有让 `@gi-tcg/core` 反向依赖 `@gi-tcg/agent`，也没有让求值器直接读取文件或锦标赛状态？
7. V2 的 entry / edge / verdict / local rule / script checkpoint 是否使用正确的 all / any 模式和当时 slot，赛后求值是否完全不推进状态机？
8. portfolio 的 general 与 single 是否有独立快照，是否避免用单个 trace 的判定层视图替代另一层状态？
9. 首版是否保持 GamePlan、核心查询、候选加权分和现有提示词不变？
10. 测试是否能证明畸形输入安全拒绝、不可读如实报告、旧功能无行为变化？
11. 求值结果与诊断是否都透传 `perspective` 与 `transferable`，fieldView 是否绑定字段视角，`forbidWinner` 与 `maxMechanicRound` 是否在校验阶段强制生效？
12. `intent` / `intent-is` 是否只读取瞬时快照，跨切片差分是否只由 `PlanMetricV1` 外层组合？
