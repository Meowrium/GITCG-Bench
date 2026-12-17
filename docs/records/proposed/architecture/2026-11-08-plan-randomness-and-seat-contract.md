# Agent Note: 赛前计划的环境随机与座位输入契约

Status: proposed —— 仅完成 B7/B8 决策契约；未修改实现、未运行对局

## Problem

B7 与 B8 共享同一个前提：赛前计划是由内容寻址的政策，对局结果还取决于环境随机、物理座位、对手与执行配置。若不先区分这些输入，计划身份、结果归因和静态回放会互相混淆。

只读核对得到以下当前行为：

- `game-plan-v1.ts` 的规则是 `when → then` 的有序匹配链；`game-plan-v2.ts` 只增加 intent 层。现有 `opp.threat.lethalP` 与 `opp.hand.hasCardP.<defId>` 能提供单点概率条件，但没有环境随机节点、分支期望计算或分支展开记录。
- `validate.ts` 的 `computePlanId` 对剔除 `planId`、谱系、`createdAt`、`sampling` 后的内容做稳定序列化并取 SHA-256 前 12 位。环境 raw seed、派生种子和作者采样 seed 都不代表计划的行为内容。
- `fields.ts` 已有 `PlanFieldContext.side`，但没有公开 `self.side`；`turn` 直接读取决策时刻的 `state.currentTurn`。行动窗切换会改变该值，因此它不能回答本回合谁先行动。
- `plan-player-io.ts` 在每个 `roundNumber:currentTurn` 键变化时重置回合内状态，但这个键包含行动窗切换，不能直接充当回合首位玩家快照。
- `core/src/game.ts` 把初始 `currentTurn` 设为 0，`core/src/base/mutation.ts` 的 `stepRound` 只递增回合并保留 `currentTurn`。当前引擎的固定座位 0 先手是实现事实，不应写成计划层永久假设。
- `batch-runner.ts` 的 `seatPairs` 已对同一 raw seed 展开 side 0 与 side 1 两局，并要求 `alternateFirstPlayer: true`。仅交替座位仍会把座位与 seed 奇偶关联，不能替代同 seed 跨座成对。
- `plan-replay.ts` 只重放归档决策点上的 `when`，没有执行未选动作，也没有未观察随机分支的状态。`ReplayPoint.side ?? ReplayCorpus.side` 已能提供回放视角；回合首位玩家快照没有对应归档字段。
- `core/src/random.ts` 将骰流、洗牌、搜索和策略拆成独立种子域；`docs/development/random-seeds.md` 明确同 raw seed 只保证开局段配对，不保证整局随机事件逐项对齐。
- `runtime/adapters/sim-adapter.ts` 的单步推进用固定对手 stub 完成模拟，适合可行性检查。把这个 stub 的对手行为当作期望收益依据会引入一种未声明的对手政策。

本文覆盖 backlog B7 与 B8，只决定契约，不给出强度结论，也不实现 schema、执行器或统计代码。

## Decision

### 环境随机与对手混合分层

环境随机属于单份计划内部的显式分岔与期望计算；对手混合属于计划种群的选择分布，两者不共用 schema、种子或归因键。

环境随机节点只描述骰面、抽牌、回合首位玩家等由引擎规则解析的事件。节点在求期望时不抽样，执行对局时才由引擎给出实际结果。对手选择哪个动作、对手从哪份计划上场，都不是环境随机节点。

对手混合沿用 `docs/records/proposed/testing/2026-10-08-arena-matrix-to-meta-solver.md` 的种群层方向：输入是两两对战矩阵，输出是计划种群上的混合权重与可利用度。混合权重保存在独立的元博弈产物中，不写入 `GamePlanV1/V2`，也不进入 `planId`。

当前计划不接受 `mix`、`sample`、`randomChoice` 或行为 seed 一类键。现有 `sampling.seed` 仍只描述作者模型的生成过程，继续排除在 `planId` 之外。若以后单独批准计划内随机政策，权重与随机算法版本属于行为内容并进入 `planId`，每次执行的 seed 仍是运行元数据；该扩展不在本契约授权范围内。

### 环境随机节点的结构

计划中的环境随机结构至少包含下列逻辑字段；实现可以保持现有 V1/V2 判别方式并增加可选段，但不得把这些含义塞入自由文本 `reason`。

| 逻辑字段 | 契约 |
|---|---|
| `when` | 在当前玩家视角状态上判断该节点是否适用，复用封闭字段词表与 `evaluateWhenAll`。 |
| `event` | 指明环境事件种类、概率模型标识与概率模型版本。首版闭集为 `diceRoll`、`draw`、`roundFirstMover`。 |
| `branches[]` | 每项含稳定分支 id、在事件后玩家视角状态上求值的条件、精确概率和后续节点。分支 id 在同一节点内唯一。 |
| `continuation` | 后续可以是决策节点、环境随机节点或叶子。结构必须有限且无环。 |
| `utility` | 叶子收益只能是允许的引擎事实或显式标注的 LLM 先验；同一组候选必须使用同一收益尺度。 |

分支条件必须互斥并覆盖该概率模型的全部结果。概率必须来自当前公开信息下的精确引擎模型，且总和为 1。实现可以使用精确枚举或闭式组合计算，不得用蒙特卡洛抽样代替。无法得到精确概率、分支不完备、概率和不为 1、收益尺度不一致或事件不受支持时，该节点不得参加实时动作选择。

未知牌表不得默认使用均匀分布。只有牌表构成和剩余副本计数对玩家可用时，`draw` 才能计算概率。当前引擎的回合首位玩家模型可以退化为概率 1 的座位事实，但计划不得从 seed 奇偶推断该事实。

期望按递归定义计算：

```text
EV(node) = Σ probability(branch) × EV(continuation(branch))
EV(leaf) = utility(leaf)
```

决策节点在合法候选之间选择期望最高者。并列时使用计划中显式声明的固定顺序；没有声明时使用现有候选顺序。期望计算过程不消费引擎随机迭代器，不读取未来 seed，不构造隐藏牌序的实际值。

执行器遇到实际环境结果后选择匹配分支。没有分支匹配或后续节点不可求值时，不得任取分支，也不得把缺失概率当成 0；执行器记录 `unresolved_chance`，再按计划已有的非随机回退路径处理。

### 叶子与单步推进的边界

叶子收益只允许三类输入：

1. 引擎终局事实，按预先声明的记分变换成收益；胜、负、平的映射必须写入计划并进入 `planId`。
2. 分支后玩家视角中可计算的引擎事实，例如生命值、骰面、合法动作可行性。事实口径必须引用固定函数或字段版本。
3. 显式标注为 `llmPrior` 的有限数值先验。该数值是作者判断，不是胜率测量、神经网络价值或实验读数。

叶子不得读取信息集蒙特卡洛树搜索（ISMCTS）、神经网络（NN）价值、`plan_eval` 产物、真实未来状态或隐藏信息确定化采样结果。对手尚未行动的位置只能停在叶子上使用允许的先验，不能用 `SimAdapter` 的 declareEnd stub 继续推演并声称得到对手下的期望。

`SimAdapter.step` 可以为己方动作可行性及环境事件转移提供引擎事实。它不构成 B7 的期望计算器，也不改变 D3 只回答动作可执行性的边界。

实时执行记录必须能重建本次比较：节点 id、概率模型标识与版本、各候选期望、并列裁决、实际解析到的分支 id、最终规则键和回退原因。记录中的期望是执行时计算结果，不等同于静态回放独立验证结果。

### 计划身份与结果归因

`planId` 继续只标识计划行为内容。环境事件声明、概率模型标识与版本、分支条件与概率规则参数、后续结构、叶子收益及其来源、候选并列顺序都进入内容哈希。运行时按公开状态算出的分支概率是执行读数，不写回计划，也不改变 `planId`。旧计划没有环境随机段时，序列化输入不变，`planId` 不变。

以下值不进入 `planId`：对局 raw seed、`deriveVersion`、骰流与洗牌等派生种子、物理座位、对手身份、作者 `sampling`、元博弈混合权重及其执行 seed。它们是运行条件或外部选择，不是单份计划的行为内容。

同一 `planId` 不承诺同一胜负。单次结果的归因键至少包含 `planId`、引擎代码版本、`gameVersion`、raw seed、`deriveVersion`、完整派生种子清单、双方牌表、`planSide`、对手身份与配置。环境随机节点另以节点 id、实际分支 id 和最终规则键定位机制差异。

归因按以下规则判读：

- 只有 raw seed 或座位不同，属于运行条件不同；用同 seed 跨座成对和批量统计比较，不能用单局结果评价计划。
- raw seed 相同但计划或对手不同，只能声称开局段具有配对条件；随机流消耗次数分叉后，不得声称后续骰面或抽牌逐项对齐。
- 在仓内 seeded contract 范围内，计划、对手、代码与数据版本、全部种子和座位都相同而动作序列不同，按复现失败排查，不得用“随机性正常”解释。
- 期望相同不代表单次结果相同，单次胜利也不证明期望模型正确。强度判断仍需要独立的对局评估。

### 静态回放的随机边界

静态回放只处理已经归档的决策点，不展开未观察的环境分支，不计算反事实期望，不验证未选动作的收益。

对含环境随机结构的计划，静态回放可以重算归档状态上的节点入口条件和实际结果后的分支条件。执行 trace 中的候选期望与实际分支只能标为执行期记录，不能标为回放独立复算。缺少事件后状态、概率模型或分支信息时，该点标记为 `not-evaluable`，不得转成条件假、概率 0 或零匹配证据。

静态回放不得根据环境随机节点的零匹配删除或收紧规则。验证期望正确性需要对应的实时执行记录；验证强度需要另跑对局，两者都不能由现有 `plan-replay` 代替。

### 座位字段的含义

B8 采用已决定的路线①：座位成为计划可读取的引擎事实，评估必须同 seed 跨座成对。新增字段只有 `self.side` 与 `self.firstMoverThisRound`，两者加入 `STATIC_FIELDS`，不受 `sequenceFields: false` 影响，并供 V1、V2、opening、phase、intent 与 budget 的同一字段求值器使用。

| 字段或上下文 | 类型 | 契约 |
|---|---|---|
| `self.side` | `0 \| 1` | 返回 `PlanFieldContext.side`，即本计划当前执舵的物理座位。整局不变，不从 seed、局号或先后手反推。 |
| `roundFirstMover` | `0 \| 1 \| undefined` | `PlanFieldContext` 的可选内部快照，不开放为计划顶层声明，也不单独作为计划字段。 |
| `self.firstMoverThisRound` | `boolean \| undefined` | 快照存在时返回 `roundFirstMover === side`；快照不存在时返回 `undefined`。 |

`roundFirstMover` 在进入每个新回合、任何行动窗切换之前，从引擎玩家视角的 `currentTurn` 记录一次。同一回合后续行动、快速动作和宣布结束都不改写它。回合 0 的开局选择出战角色与换牌没有回合首位玩家，返回 `undefined`；首次重掷时若已建立第 1 回合快照，可以求值。

`self.firstMoverThisRound` 表示本回合行动阶段的首位行动者，不表示当前 `turn`、先宣布结束者或上一回合胜者。首位行动者被跳过行动也不改变快照。若 IO 首次观察到某回合时已经错过回合开始且没有快照，保持 `undefined`，不得用决策时刻的 `currentTurn` 补猜。

实时求值不得假设座位 0 永远是首位行动者。当前引擎行为只作为本次快照的来源之一，今后引擎改变首位玩家规则时，字段仍按快照工作。

### 静态回放的座位默认

静态回放继续用 `ReplayPoint.side ?? ReplayCorpus.side` 求 `self.side`，不新增座位默认。旧语料缺少逐点 side 时沿用现有文件侧回退，不改变旧读数。

本阶段不从归档决策时刻的 `currentTurn` 重建 `roundFirstMover`，因此静态回放不注入该快照，`self.firstMoverThisRound` 返回 `undefined`。引用它的原子条件一律为假，包括与 `false` 比较或写 `!= true`；`anyOf` 的其他成员仍独立求值。

回放报告必须列出被该默认影响的规则键并标记 `not-evaluable`，不得把这些规则的零匹配解释为规则无效。此处理选择回放侧 warning，不拒绝整个回放任务。

### 跨座成对的强制校验

计划校验与批次校验分开选择：

- `validateGamePlan` 将两个字段视为合法字段，不因计划尚未绑定批次配置而拒收或报警。
- 任何实时计划评估只要主计划、对手计划、portfolio general 或任一 single 引用这两个字段之一，就必须设置 `seatPairs: true` 与 `alternateFirstPlayer: true`。缺少任一配置时在 0 局运行前直接拒收，不选 warning。
- 原始 `validateBatchRuntimeConfig` 只看见配置，计划感知检查放在计划与对手全部装载后的批次边界。所有实时入口都必须经过该检查，不能只保护单个 CLI。
- 批次完成后，采用座位的计划只有在每个 raw seed 都恰好具有 side 0 与 side 1 各一条有效结果时，才可进入强度采用判断。缺侧、重复侧或失败局使该 seed 的配对不完整，不得用剩余单侧结果代替。

纯静态回放不是实时强度评估，不强制 `seatPairs`，按上一节的 warning 处理。未引用座位字段的旧计划不受新增批次限制。

两个字段只是规则内容中的字段引用，沿用现有 `computePlanId` 即可进入哈希。内部 `roundFirstMover` 快照不进入计划文件，不另加 `requiresSeatPairs` 声明键，避免计划与批次出现两个配置真源。旧计划字节与 `planId` 不变。

### 实现验收契约

后续实现至少验证以下行为；本任务不执行这些未来测试：

- 环境随机：分支不完备、概率无法精确求得、叶子引用 ISMCTS/NN、对手动作被写成环境事件时均拒收；期望计算的并列顺序固定；未观察分支在静态回放中为 `not-evaluable`。
- 计划身份：仅改变运行 seed、座位或对手混合权重不改变 `planId`；改变分支概率规则或参数、概率模型版本、叶子先验或并列顺序会改变 `planId`。
- 座位求值：覆盖回合开始我方先行动、对手先行动、行动窗切换后快照不变、回合 0 未定义、错过回合开始未定义。
- 座位回放：`self.side` 沿用逐点视角；首位玩家字段缺快照时原子条件为假并产生诊断；旧计划回放字节不变。
- 座位批次：未开 `seatPairs` 的引用计划在 0 局前拒收；同一计划在 `seatPairs` 批次中两侧都执行对应规则；缺少任一侧的 seed 不进入强度采用判断。

## Alternatives considered

- **只保留概率阈值字段**：`lethalP` 与 `hasCardP` 能回答单点条件，不能表达环境结果后的后续结构，也不能计算多个后续的收益期望，因此不采用。
- **用隐藏信息确定化、ISMCTS 或 NN 给叶子赋值**：这些输入超出 engine-only 与允许先验的范围，并会把对手政策或外部价值模型混入计划收益，因此拒绝。
- **把对手混合写进每份计划**：这会把种群选择与环境随机合并，并使单份计划身份随外部对战矩阵变化，因此拒绝。
- **把对局 seed 计入 planId**：这会把同一行为内容拆成多个身份，也不能提高复现所需的信息量，因为派生版本、座位和对手仍在计划外，因此拒绝。
- **用 `turn` 或决策时刻 `currentTurn` 表示回合先手**：行动窗切换会改变该值，因此拒绝，改用回合开始快照。
- **静态回放缺快照时默认座位 0 先手或默认 false**：两种做法都会制造确定但未经证实的事实，并使 `== false` 产生假匹配，因此拒绝，改用 `undefined` 与诊断。
- **含座位字段但未跨座成对时仅 warning**：warning 会允许座位与 seed 奇偶继续混淆，因此实时评估选择直接拒收。
- **每座各写一份计划**：这是已排除的路线②，会增加计划身份与分座统计成本；本契约不采用。
- **维持座位不可读**：这是已排除的路线③，不能提供按座位表达策略的能力；本契约不采用。
- **把 `SimAdapter` 的对手 stub 当作期望中的对手政策**：该 stub 只服务于单步推进，未声明真实对手混合，因此拒绝。

## Consequences

本契约把 B7 分成两个可独立评审的对象：计划内的环境随机与期望，以及计划种群外的对手混合。前者可以继续设计精确概率模型与执行记录，后者继续沿用 arena 元博弈提案，不互相阻塞。

B8 后续实现的主要接触点是 `fields.ts`、`plan-player-io.ts`、`plan-replay.ts`、批次计划装载与校验边界、`prompts/field-reference.md` 及对应测试。B7 后续实现还需要独立的环境随机结构、期望求值与执行记录模块；不得把该结构仅写入提示词而不进入计划内容哈希。

仍有以下边界：

- 首版环境事件闭集之外的事件需要另增概率模型与版本，不能由 LLM 自由填写概率后混入实时选择。
- 精确枚举或闭式计算的成本上限由实现任务给出；超过上限必须拒收或回退并记录，不得改成未声明抽样。
- LLM 叶子先验的校准、环境期望是否改善决策、座位字段是否改善强度，都需要独立实验。本契约只提供表达与归因能力。
- 静态回放始终不能替代未观察分支的反事实计算；若未来要支持该能力，需要新增归档输入与独立验证口径。
- 当前引擎固定座位 0 先手只说明字段可以读取现状，不构成先后手效应或策略收益证据。
- 对手混合求解、混合执行与可利用度评估仍归元博弈工作项，本契约不宣称其中任何一项已经实现。

本任务未运行新对局、未读取或生成实验读数，也未修改 central backlog。
## 实现收尾（B8，2026-11-09）

座位字段的一等输入已落地（`fields.ts` 的 `self.side` / `self.firstMoverThisRound`、`roundFirstMoverSnapshotOf` 的回合开始快照、`plan-player-io.ts` 逐拍快照、`plan-replay.ts` 的静态回放 not-evaluable 注记）。本节记收尾批次对**采用侧**与**检查面**的决定。

**① 采用侧逐 raw seed 成对校验。** `plan:gate` 支持 `--seat-pairs`：两批都以 `seatPairs` 跑（`--games` = 总局数 = 2 × seed 数，须为偶数，每个 seed 跑 side0/side1 各一局），配对走**独立于 `seedPairsOf` 的 side-aware 路径** `seatAwarePairsOf`（键 = `(seed, planSide)`，两条座次各产一个配对）。为什么不把键改在 `seedPairsOf` 里：那个函数的契约是「每 seed 每臂一局、重复 seed 显式报错」，座次成对批**按设计**每 seed 两局；把两种要求塞进同一函数，要么给旧契约开口子（容忍重复 seed，静默丢掉一条座次的区分力），要么让座次成对永远不可用。两条路径并列，`seedPairsOf` 一个字符未动（已提交用例 `batch-runner-seatpairs.test.ts` 仍绿）。采用判定前用 `seatPairCompletenessOf` 分别校验两臂：缺侧、重复侧、失败局（失败局在 `perGame` 里表现为缺侧）都会让 `judgeGate` 给出 `incomplete-seat-pairs` 守卫（inconclusive + `adoptionBlocked`），而不是让座位效应混进 ΔWR。计划或对手计划引用座位字段而不开该旗标时，0 局前直接拒收；不给该旗标的缺省路径行为与诊断逐字不变。

**② 0 局前检查的覆盖面。** `planReferencesSeatFields` 在 `runPlanBatch` 内覆盖 `config.plan`、对手计划、`portfolio.general` 与每个 single（`when.field` 递归读，含 `anyOf`，不扫 `reason` 文案）；所有实时装载入口（batch / arena / ablate / gate / opening-probe / rule-ablation / select / mixed-strategy）都经 `runPlanBatch`，因此共享同一道 0 局前拒收，不存在只查主计划的旁路。`plan:gate` 另在装载后自查 base / revised / 对手三处（它自己也是装载入口）。

**③ 静态回放诊断与 fields-lint 决定。** `report.md` 已经渲染 `seatFieldsNotEvaluable`（列出受影响的规则键并标明 not-evaluable，不读成零匹配证据；无引用时不落该行，旧产物文案不变）。**不新增 fields-lint 静态类**：座位成对与否是**批次配置**的属性（`seatPairs` / `alternateFirstPlayer`），计划文件本身看不到它，plan 级 linter 无法判定；而运行期已有 0 局前拒收（精确到具体入口与字段）与 report 诊断两层覆盖。为一个 lint 无法判定的条件新增 finding 类，只会把配置错误伪装成计划错误。

**④ 回合开始快照的完整对局验证。** 用真实引擎跑一局到终局，按 IO 同一规则逐拍记快照：每回合的快照等于该回合首次观察到的 `currentTurn`，同回合后续拍（含行动窗切换、`currentTurn` 翻转）不改写已定快照。这是引擎事实层面的验证，不是强度证据。

**⑤ 采用侧降级（`plan:select`）。** 候选的两条方向批若不能覆盖每个 raw seed 的 side0+side1 各一条，`pairedScoreOf` 给出 `seatPairComplete=false`，`toSelectionCandidate` 把 `winRate` 降为 null（不是 0%），选择器按「无强度读数」处理并在 `report.md` 标注；旧产物无 `perGame` ⇒ `null`（未记录），读数不变。

本批同样**不把字段存在当作强度证据**：座位字段是否改善强度仍需独立预注册实验（同上文边界条目）。

## 实现收尾（B11，2026-11-10）

B7-a 的「分支条件必须互斥并覆盖该概率模型的全部结果」在实现里只剩**概率**一半：概率总和 = 1 由 `validateChanceNode` 强制，条件覆盖完全没有判据。后果是条件全假时 chance 节点 EV 算得 0 并照常 `applied`，上层 `decision` 于是把"作者没写这个世界"读成"各候选并列 0"，按 `tieOrder` / 声明序选中首候选，覆盖规则的选择。本节把缺口补成**结构可判**的契约。

**① 判据选「末尾唯一无条件兜底」，不选「静态证明条件互斥且穷尽」。** 分支条件引用的是运行期事实（`dice.*` / `round` / `self.*`），静态证明它们的析取恒真既不可判定也易误判；而执行期选分支的唯一依据是**声明序取首个命中**（`matchChanceBranch`），所以只要保证"最后一条无条件、且之前没有别的无条件分支"，覆盖在当前世界就永远成立，且判定只看结构。三条约束（存在兜底 / 唯一且无条件 / 可到达）在 `chance-node.ts` 的 `chanceCoverageIssuesOfBranches` 落地，`validateChanceNode` 内联调用它，`validateGamePlan` 把路径映射成计划级 `chance.branches[…]`；概率腿原样保留——两者并列，概率和 ≠ 覆盖。

**② 运行期另留一层，不把装载期当成唯一防线。** `evaluateChanceValue` 在 `ChanceEvalReading.zeroCoverage` 里点名"条件全假的 chance 节点"，`executeChance` 见到即判 `unavailable` / `no-branch-coverage`，并在 trace 落增量可选键 `uncoveredChanceNodes`。这条腿专门兜住两类输入：旧计划（本契约之前产出的 chance 段）与绕过装载校验直接构造 `PlanPlayerIO` 的调用方。EV 的数学值仍是 0，改动只是**不许接管**；真实零收益（兜底叶子先验 0）照旧 `applied`。

**③ 所有实时入口共用同一判据。** 装载侧 `loadPlanWithValidation` / `loadPortfolioWithValidation` 本来就经 `validateGamePlan`，覆盖腿随之生效；批次侧 `runPlanBatch` 在 0 局之前对 `plan` / `opponent` / `portfolio.general` / 每个 single / 对手 portfolio 跑 `chanceCoverageProblemsOfPlan`（只读覆盖腿，与装载期同一实现），拒收文案给 `来源 → chance.branches[…]: 原因`。位置与理由同 B8 的座位字段检查：程序化调用方不能有旁路。

**④ 兼容与迁移边界。** 无 `plan.chance` 段的计划逐字节不变（`planId` 也不变）。含 chance 段的旧形状里有两类**不再合法**：多条无条件分支（执行期只命中第一条，其余是死分支）与只有条件分支（世界不在其中时零覆盖）。仓内没有 `examples/` 或产物计划含 chance 段，受影响的只有三份测试夹具（`chance-node.test.ts` / `chance-executor.test.ts` / `chance-wiring.test.ts`），已按"条件分支 + 末尾唯一兜底"迁移；不静默放宽任何判据。

**⑤ 可复现证据。** `chance-node.test.ts` 覆盖缺兜底 / 兜底带 `when` / 兜底不在末尾 / 多个兜底 / 兜底不可达 / 合法兜底 / 条件分支 + 兜底 / 嵌套节点；`chance-executor.test.ts` 覆盖零覆盖拒收与"真实零收益仍接管"；`chance-wiring.test.ts` 覆盖 `PlanPlayerIO` 不接管 + 真对局回填，以及 `loadPlanWithValidation` / `runPlanBatch` 的拒收与合法计划正常跑通。本机全量 vitest 在文件发现阶段挂起，按既有做法用 `packages/gi-agent/temp/vitest.b11.config.ts` 跑 scoped 三文件（69 passed）；`packages/gi-agent` 的 `pnpm check`（tsc）exit 0；`pnpm docs:check` 全绿。
