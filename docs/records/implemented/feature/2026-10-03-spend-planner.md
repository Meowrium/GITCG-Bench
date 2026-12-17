# Agent Note: 剩余回合资源规划器（spend-planner）实施方案

Status: implemented —— 已落地（`spend-planner.ts`/`spendGate` 已在 `packages/gi-agent/src/runtime/plan-oneshot/` 存在）；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

- 状态：**已落地**（本文件为实施方案原文）
- 日期：2026-10-03 · 范围：`packages/gi-agent/src/runtime/plan-oneshot/`

> **§0.5 实现前审计勘误（2026-10-03，四路并行只读审计，代码未动）**
> 主干断言全部核实属实；以下 9 处修正已就地并入正文，此处留总账：
> 1. §1 表 R3 行出处：`:16` → **`:18`**（另 `:42` 复现）；INFRA-DIAGNOSIS `:40` 的 iter-1 "27/27" 与 `:16`/`:80` 的 28 次系**源文档内部笔误**（应为 27/28）。
> 2. §3.1 入口：规则链扫描不在 `notify`（它只存 `latestState`），在 **`choosePlanAction`（plan-player-io.ts:802）**；validActions 的 index/actionCase/requiredCost 来自 **RPC `ActionRequest.action[]`**（index 本地合成，VALID 过滤后保留 RPC 下标，:156/:806-807/:1697-1699），不在 PbViewState 上。
> 3. **§3.2 `payable` 判据用错函数**（唯一会直接导致实现错误的一处）：`checkDice(required, chosen)`（dice.ts:124）校验的是**已选子集**（ALIGNED 时强制 `chosen.length === requiredCount`），把整池 D 传入会系统性假阴性。正确判据 = **`chooseDice(required, dice)`（dice.ts:29）**，返回全 false ⇒ 付不起；这正是 core 引擎的自动选骰路径（core/src/utils.ts:697 先自动选再 checkDice）。另：`checkDice` 只跳 ENERGY 不跳 LEGEND（demand 已剔 LEGEND，无影响）。
> 4. §4.1 `demand` 类型：`ReadonlyMap<DiceRequirementType, number>` → **`ReadonlyDiceRequirement`**（typings `common_enums.ts:42`，= `ReadonlyMap<DiceType, number>`，数值与 DiceRequirementType 对齐；ALIGNED=8/ENERGY=9/LEGEND=10 属 DiceRequirementType，OMNI=8 属 DiceType）。
> 5. §4.2 `effectiveDamage` 需要**按目标分次**的 preview：`action-match.ts` 的 `damagePreviewsOf`（:126）是**模块私有**——需**新增导出**（纯增量，不改任何既有行为）。
> 6. §4.1 `effectless` 注释"与 fallback 的 c4 避让同口径"**不准确**：c4 有"池空放行"逃生口（plan-player-io.ts:1164），且 baseline 政策与门控搜索路径不过滤。规划器的"永不选中"是**刻意更严格**的口径（解不开 ⇒ 弃权，不接管）。
> 7. §6.1：`PlanTraceWriter` 实为 **`PlanTraceCollector`（trace.ts:519）**；新增可选键需改 **5 处**（①接口字段 ②`Omit` 排除列表 ③交叉参数类型 ④**:540 的 destructure**（漏掉会被 `...rest` 原样透传、条件 spread 失效）⑤条件 spread）。lean 模式实测**只替换 `stateSignature`→`sigHash`**（plan-player-io.ts:462/:701-711），新键默认存活、**免适配**（§6.1 第 2 点的担忧不成立，验证步骤保留但预期直接通过）。
> 8. §12/#14 的前置阻塞：`packages/gi-agent/AGENTS.md` **存在非法 UTF-8 字节**（byte ~12968，一个被截断的 3 字节序列），`read` 工具拒读；编辑前必须先修该字节。
> 9. 时点校正：INFRA-DIAGNOSIS 的 R2（调和弃牌规格）已在 **2026-09-29 批实装**（`TuningDiscardSpecV1`，AGENTS.md:43 / oracle-free-harness-metrics.md §10.39），"未实装"仅对该审计时点成立；本方案 P3 正是复用该 `discard.prefer` 口径，无冲突。sha16（精确 14 条）钉的是**合并后的系统提示词**而非单个 .md 文件；本方案不改提示词 ⇒ 不触发，结论不变。
- 动机来源：基础设施审计 `output/attribution-testdata/_audit-infra/INFRA-DIAGNOSIS.md` 的 **R1 / R2 / R3 / R6**
- 相关前作（**必读，本方案刻意不再走一遍它的失败路径**）：
  - `docs/records/archived/feature/2026-09-30-route-a-gated-search.md`（路线 A 门控搜索，**P0 已暂停**）
  - `packages/gitcg-theory/paper-scout/analysis/lookahead-planning-literature.md`（前瞻算法文献调研）
  - `output/option-seq-probe-20260930/REPORT.md`（方案 B 终审："表达力不是瓶颈，可达性与取舍才是"）

---

## §0 一句话

在**执行期**加一个**确定性、纯函数**的"这一拍该花多少骰子买多少有效价值"的规划器，
**只改写那些"本拍明明有正值可付动作、树/兜底却选了零收益的结束动作（declareEnd / 无理由调和）"的决策点**，
不改 schema、不改计划文件、不调 LLM、不动提示词。

---

## §1 问题（自包含证据）

三个症状（①不打更高收益的技能、浪费骰子 ②无收益甚至负收益调和 ③不遵循锚点）中，
**①和②有一个共同的、可机械证明的形态**：

| 事实 | 取数 | 出处 |
|---|---|---|
| `fallback.policy` 走 `conservative` 时，**只要候选里有 `declareEnd` 就直接选它** ⇒ 该回合剩余骰子全部作废（骰子不跨回合） | 代码 = `plan-player-io.ts` 的 `applyActionFallback`（`policy === "declare_end" \|\| "conservative"` 分支直接 `find(declareEnd)`） | INFRA-DIAGNOSIS §R1、`plan-player-io.ts:1090-1120` 的口径注释块 |
| fallback 点**全是** declareEnd | 28/28（iter-1）、25/25（iter-3） | INFRA-DIAGNOSIS.md:16 |
| 囤掉的骰子 | iter-1 **49 枚**（1.81/局）、iter-3 **24 枚**（1.09/局） | INFRA-DIAGNOSIS.md:41 |
| 那些点上**当时都有 ≥1 个合法、付得起、非结束的动作** | 27/27、17/22（含 0 费牌） | INFRA-DIAGNOSIS.md:18（R3 行，:42 复现）；注意 :40 的 iter-1 "27/27" 系源文档笔误（应为 27/28） |
| 只把 policy 换成 `baseline`（同一棵树、同种子、零 LLM） | 囤骰 **49→1**，胜率 50%→83.3%（n=6，**方向性，不构成强度结论**） | INFRA-DIAGNOSIS.md:16 / :63-70 |
| 换 policy 会同时让 `fallbackRate` **上升** 13.8%→32.3%、`coverage` **下降** 85%→67% | ⇒ 这两个读数**不是质量读数**，跨 policy 不可比 | INFRA-DIAGNOSIS.md:185 |
| 调和（iter-3）10 次**全部**弃 `hand[0]`，含树自己依赖的 `祭礼剑` / `交给我吧！` / 锚点 `冒险憧憬` | 审计 R2 | INFRA-DIAGNOSIS.md:17 |

**结论**：R1 的机制是"**用'结束回合'回答'规则链没意见'**"，而规则链没意见的那些点上，
**合法动作是有的、骰子是付得起的、价值是正的**。所以这不是表达力问题、也不是搜索问题，
是**打分/兜底层缺一个资源感知的选择函数**。

---

## §2 为什么这**不该**写成教科书背包（两个坑，必须先讲清）

直觉是"这是背包：价值 = 伤害、重量 = 骰子费、都在候选里现成"。**这个直觉一半是错的**，
把两个坑写在这里，避免实现者照着教科书背包写完之后发现它判不了调和。

### 坑 1：调和在纯 `伤害/骰子` 目标函数里是"无感"的，不是"劣势"的

调和（元素调和）的机制：**1 枚任意骰 + 弃 1 张手牌 → 1 枚出战角色元素骰**，**总骰数不变**，
本拍伤害 **0**。所以在 `max Σdamage s.t. Σdice ≤ D` 里，调和的**重量是 0、价值是 0**——
目标函数对它**完全无感**，做与不做同分。

⇒ **纯 v/w 背包从定义上就判不了调和**。这恰好就是审计里"无收益甚至负收益调和"的数学形态：
不是权重算错了，是**目标函数缺了"为后续项解锁"这一项**。

⇒ 调和必须被建模成**改变供给的动作**（`supply − {任意一面} + {出战元素面}`，代价 = 1 张手牌），
即背包状态是 **(骰子多重集, 手牌多重集)**，不是一个标量预算。

### 坑 2：骰子可以跨步精确记账，**伤害不能**

- **骰子**：守恒、无对手交互、调和的变换是确定的 ⇒ **跨步记账是精确的**。
- **伤害**：preview 是**单步**读数；反应/附着会随顺序变化，对手还会夹在中间 ⇒ **多步序列上求和不可靠**。

⇒ 正确的分解是：**背包的对象是"骰子的可达性"，不是"伤害总量"。**
即"**用 k 张手牌（调和）买一个目标动作的可付性**"，而不是"选一个最大伤害的动作集合"。

### 坑 3（附带）：现在的"价值"不折算溢出

`previewDamageVsOpponent(action, ctx)`（`action-match.ts:180`）是**裸求和、不 clamp**：
5 点伤害打在 2 血角色上记 **5**。按伤害/骰子算密度时，这会让规划器**为溢出伤害多付骰子**。
真价值必须是**有效伤害** `min(dmg, hp)` + 斩杀项（见 §4.2）。

---

## §3 设计

### 3.1 形态

```
                ┌──────────────── PlanPlayerIO（执行期）────────────────┐
 rpc 的 action ─▶│ choosePlanAction（:802；读 notify 存的 latestState）   │
 分支（:752）    │ 规则链扫描 → 命中 / 兜底（= 树的选择，归因逐字不变）    │
                │        ↓                                             │
                │  buildSpendInput(暴露视图, validActions)             │
                │   （validActions 来自 ActionRequest.action[]：index   │
                │    本地合成、VALID 过滤后保留 RPC 下标，:806-807）      │
                │        ↓                                             │
                │  shouldTriggerSpend(事实, 开关)  ← 纯函数，零副作用    │
                │        ↓ fire                                        │
                │  planSpend(input)  → SpendPlan（纯函数，无 IO/无随机）  │
                │        ↓ choiceIndex ≠ null                          │
                │  规划器接管本点动作；树照常做归因与计数                  │
                └──────────────────────────────────────────────────────┘
```

与路线 A 的**结构**同形（判据纯函数 / 编排在 `plan-player-io` / trace 增量可选键 / 默认关逐字节不变），
但**决策内核完全不同**：路线 A 调引擎 ISMCTS（重、随机、需内部 `GameState`），
本方案是**闭式确定性算术**（微秒级、无随机、只需要暴露视图）。

### 3.2 算法（四个步骤，全部确定性）

记：

- `slate` = 本决策点的 **VALID** 候选（= 已有的 `validActions`，含 `index` = RPC 下标）
- `D` = 己方骰子多重集（`self.dice` 的骰面数组）
- `H` = 己方手牌 defId 列表（= 可调和的份数上界）
- `active` = 出战角色元素（= 调和的目标面）
- `demand(a)` = 候选 a 的**骰子**需求多重集（从 `requiredCost` 取，**剔除 `ENERGY` / `LEGEND`**）
- `value(a)` = **有效伤害**（§4.2）
- `payable(a)` = `chooseDice(demand(a), D)` 返回**非全 false**（**复用 `packages/utils/src/dice.ts:29` 的权威自动选骰**——core 引擎同路径；**不要**用 `checkDice`（dice.ts:124）：它校验"已选子集"（ALIGNED 时强制 `chosen.length === requiredCount`），传整池会系统性假阴性；更不要自己写支付逻辑）

**Step 1 — 可付集**
`P = { a ∈ slate : payable(a) }`。排除 `declareEnd` 另计（它的 `value = 0`）。

**Step 2 — 当前可达的最高有效价值**
`V* = max{ value(a) : a ∈ P }`（`P` 为空 ⇒ `V* = 0`；`value` 可为 0）。

**Step 3 — 本拍选择**

| 条件 | 本拍动作 | `reason` |
|---|---|---|
| `V* > 0` | `argmax_{a ∈ P} value(a)`，**同分时取 `demand` 骰数最少者**（省骰），再按 `index` 升序 | `payable_positive_value` |
| `V* == 0` 且 ∃ `k ≤ K`（`K` = 允许的调和次数，参数表 §9）使 `tuneK(D, k, active)` 之下有 `value > 0` 的可付候选 | **调和**（本筹码 = 兑现 §坑 1 的解），目标面 = `active` | `tuning_unlocks_target` |
| 其它 | **不接管**（`choiceIndex = null`） | `abstain_no_objective` |

**Step 3 的第三条是纪律，不是遗漏。** 当 `V* == 0` 且调和也解不开时，
说明"本拍没有正值动作"——但**支持区/召唤物/装备/场地（延后兑付的牌）在伤害目标函数里也是 0 值**，
规划器**看不见**它们的价值。这种点上规划器**没有资格改写的证明**，必须弃权、把选择留给树/兜底。
（路线 A 的负结果正是"没有信息的改写 = 净损失"，见 §10.1。）

**Step 4 — 结束判据（只用于 trace 归因，不改变 Step 3）**

- `V* == 0` 且无可达目标 ⇒ 若树选了 `declareEnd`，这**是有理由的结束动作**，落 `reason = "end_justified"`；
- 否则落 `end_unjustified`（这是 R1 的病态形态的机器可读标记）。

### 3.3 接管面（**只改写零收益的结束动作**）

**P1 硬性范围**：规划器**只**在"树/兜底选中的候选是 `declareEnd` 或 `elementalTuning`"时考虑接管。

- 树选了 `useSkill` / `playCard` / `switchActive` ⇒ **一律不接管**（即使规划器认为另一个更好）。
- 理由：这三类的价值含延后/Tempo/资源面（§坑 2 与 Step 3 第三条），规划器的目标函数覆盖不全；
  而 `declareEnd` 与"无理由调和"是**目标函数能证明为 0 值**的两类，改写风险最低、收益最直接。

这条边界把爆炸半径压到最小，也是 P1 能快速验收的原因。

---

## §4 接口（纯函数契约）

### 4.1 输入 / 输出

```ts
// src/runtime/plan-oneshot/spend-planner.ts

export interface SpendCandidate {
  /** RPC 下标（接管时直接回给引擎） */
  index: number
  /** 候选原始对象（接线时不必再查表；P1 只用它的 $case 与 requiredCost 校验） */
  action: RpcAction
  actionCase: string
  /** 骰子需求多重集（已剔 ENERGY / LEGEND）；= typings 的 ReadonlyDiceRequirement，直接喂 chooseDice */
  demand: ReadonlyDiceRequirement
  /** 充能需求（ENERGY 的 count 之和）——**单独判定**，不混进 demand */
  energy: number
  /** 有效伤害（§4.2） */
  value: number
  kills: boolean
  /** playCard 且 willBeEffectless ⇒ 永不选中（**刻意比 fallback 的 c4 更严格**：c4 有"池空放行"逃生口且 search 路径不过滤；规划器解不开 ⇒ 弃权，不接管） */
  effectless: boolean
}

export interface SpendInput {
  /** 己方骰面数组（含 OMNI）；口径同 fields.ts 的 self.dice */
  selfDice: readonly DiceType[]
  /** 己方手牌 defId 列表（调和份数上界） */
  selfHandDefIds: readonly number[]
  /** 出战角色元素（调和目标面）；取不到 ⇒ 规划器弃权 */
  activeElement: DiceType | null
  /** 对手角色实体 id → 当前 HP（有效伤害 clamp 用） */
  opponentHp: ReadonlyMap<number, number>
  slate: readonly SpendCandidate[]
  /** 树/兜底**原生**选中的候选（用于 gate 与 agreedWithTree） */
  treeChoiceIndex: number
}

export type SpendReason =
  | "payable_positive_value"
  | "tuning_unlocks_target"
  | "end_justified"
  | "end_unjustified"
  | "abstain_no_objective"

export interface SpendPlan {
  /** null = 不接管 */
  choiceIndex: number | null
  reason: SpendReason
  /** 规划器认定的最优目标（诊断用；= choiceIndex 或调和要解锁的那个） */
  targetIndex: number | null
  bestPayableValue: number
  tuningsNeeded: number
  /** 达成目标愿意付出的手牌数（P3 调和臂用；P1 恒 0） */
  handCost: number
  /** 机器可读的诊断（进 trace，便于事后对账） */
  diagnostics: {
    payableCount: number
    slateCount: number
    /** 被排除的原因计数：effectless / 不可付 / 零值 */
    excluded: { effectless: number; unpayable: number; zeroValue: number }
  }
}

export function planSpend(input: SpendInput, config?: SpendConfig): SpendPlan
```

**硬约束**：

- **纯函数**：无 IO、无随机、无时钟、不读任何隐藏信息（对手手牌 / 牌库 / 骰面）。
  输入里只有：己方骰面（公开）、己方手牌（公开）、对手**角色** HP（公开）、候选列表（引擎已给）。
- **never-throw**：任何输入畸形 ⇒ 返回 `abstain_no_objective`，绝不抛错（总原则与路线 A 一致）。
- **无状态**：不在决策点之间保留任何记忆 ⇒ **`planStateSignature` 不受影响**（与路线 A 同纪律）。

### 4.2 有效价值（`value`）—— 独立导出，**不修改** `candidateTieBreakScore`

```ts
/**
 * 有效伤害（spend-planner 专用价值函数）。
 *
 * 与 previewDamageVsOpponent 的区别：**同一目标上的多次 preview 按序递减 clamp 到剩余 HP**，
 * 避免"5 点伤害打在 2 血角色上记 5"导致规划器为溢出伤害多付骰子。
 * 斩杀另加常量 killBonus（默认见 §9 参数表）。
 */
export function effectiveDamage(
  action: RpcAction,
  opponentHp: ReadonlyMap<number, number>,
  ctx: ActionMatchContext,
  killBonus: number,
): { value: number; kills: boolean }
```

**实现注意**：`effectiveDamage` 需要**按目标分次**的 preview 列表，而 `previewDamageVsOpponent` 只返回聚合标量；其底层 `damagePreviewsOf`（`action-match.ts:126`，含 targetId/value/causeDefeated）是**模块私有**。落地方式 = 在 `action-match.ts` **新增导出** `damagePreviewsOf`（纯增量导出，不改任何既有逻辑），spend-planner 据此按 targetId 分组、按序对剩余 HP clamp。HP 来源：调用点的 `PbViewState.player[1-side].character[].health`（`buildMatchContext` 不带 HP，故 `opponentHp` 作为 `SpendInput` 独立入参——与 §4.1 签名一致，无需改 proto/ctx）。

**关键纪律**：`candidateTieBreakScore`（`action-match.ts:639`）**一个字符都不改**——
树内的 tie-break 改了会改变**全部历史计划**的行为（跨代可比性断点）。
规划器用**自己的**价值函数，两者的差异是刻意的、可对账的。

---

## §5 门控（`spend-gate.ts`，纯函数，与 `search-gate.ts` 同形）

| 键 | 触发条件 | 默认 | 理由 |
|---|---|---|---|
| `zero_value_choice` | 树/兜底选中的候选 `actionCase ∈ {declareEnd, elementalTuning}` **且** `V* > 0` | **开** | R1 的 27/17 个点正落在这一类；目标函数能**证明**树的选择是本拍 0 值而另有正值可付动作 |
| `unreachable_high_value` | 树选 `declareEnd`，`V* == 0`，**但** ∃ `k ≤ K` 使某 `value > 0` 的候选可付 | **关**（第二臂） | 这是"用 k 张手牌买可达性"的真背包臂（§坑 1 的解）；默认关是因为它要花手牌，风险更高 |
| `tuning_unjustified` | 树选 `elementalTuning`，且**没有任何** `k ≤ K` 能解锁 `value > 0` 的目标 | **关**（第二臂） | 直接对准"无收益调和"；默认关是因为调和也可能是"为了下回合留骰面"的意图，规划器未必看得懂 |
| `tree_fallback` | 规则链全未匹配 | **关** | ⚠️ **这正是路线 A 试过且无增益的触发面**（§10.1）；保留接口位，但不在 P1 打开 |
| `dominance` | 树选的动作被另一候选**严格占优**（value 不低且 demand 更省，或 value 更高且 demand 不更贵） | **关** | 会动 `useSkill`/`playCard`，超出 §3.3 的 P1 硬性范围 |

纪律（与 `search-gate.ts` 完全一致）：

- **只对 `method === "action"`**（opening 四类与 `selectCard` 一律不触发）；
- 逐条独立开关，`reasons` 按固定键序输出（写进 trace `spend.gate` 便于对账）；
- **总开关默认 `false`** ⇒ 执行期一个字节都不多写。

### 5.1 与 `searchGate` 的优先级（若两者同时开启）

**`spendGate` 先接管；规划器弃权（`choiceIndex === null`）时才轮到 `searchGate`。**

理由：规划器的触发面是"能被证明劣"的窄集，而路线 A 的实测是"搜索的改写不比树好"（§10.1）——
把有证明的改写放在无证明的改写之前是唯一合理的顺序。两门同时 fire 且规划器弃权时，
trace 落一条 note（`spend:abstain → search`）以便事后统计这类点的规模。

---

## §6 trace 键（`spend`）

条目级**增量可选键**，形状与 `search` 键（`trace.ts:360`）同纪律：

```jsonc
"spend": {
  "gate": ["zero_value_choice"],   // 命中的触发开关名（固定键序）
  "treeCase": "declareEnd",        // 树/兜底原生选中的 actionCase
  "reason": "payable_positive_value",
  "bestPayableValue": 3,           // V*（有效伤害）；0 = 本拍无可付正值动作
  "targetIndex": 7,                // 规划器选中的 RPC 下标（= choiceIndex）
  "tuningsNeeded": 0,
  "handCost": 0,
  "chosenBySpend": true,           // 本条目动作由规划器选定（键省略 = 没接管）
  "agreedWithTree": false,         // 规划器与树的原生选择是否一致
  "payableCount": 4,
  "slateCount": 11
}
```

- **关闭 / 未触发 / 弃权 ⇒ 键省略**：无规划器的 trace **逐字节不变**（回归测试钉住）。
- **不新增任何计数字段**：`decisionCounts` / `coverage` / `perRuleHits` / `fallbackRate` /
  `declareEndShare` 的定义与公式**逐字不变**；规划器读数**从逐条 `spend` 键聚合**。
- **不进 `planStateSignature`**（签名是 `PbViewState` 的函数，规划器无记忆）。
- **树的归因不变**：接管时 `matchedRule`（或 `fallbackUsed` + `fallbackPolicy`）**仍写树的结果**；
  只有 `chosen` 与返回给引擎的下标变成规划器的选择；唯一的例外同路线 A——
  `sets` / `setsTurn` **只在动作真的被执行时置位**，被改写时不置位。

### 6.1 落地 trace 键的实现细节（容易漏）

1. `PlanTraceEntry` 加 `spend?: {...}` 之后，**必须同步改 `PlanTraceCollector.add()`**
   （`trace.ts:536`，类定义 :519）——它的 `Omit<PlanTraceEntry, ...>` 联合与解构列表是**逐键枚举**的。
   照 `search` 的**五处**改法照抄：① 接口字段声明（:360 同区）② `Omit` 排除列表加 `"spend"`
   ③ 交叉参数类型加 `spend?: PlanTraceEntry["spend"]` ④ **:540 的 destructure 解出 `spend`**
   （漏掉它，`...rest`（:548）会把 `undefined` 键原样透传、条件 spread 永不生效）
   ⑤ `...(spend !== undefined ? { spend } : {})`。
2. `traceSignatures: "lean"`（本管线全部历史批都用它）**对新键免适配**：lean 的唯一生效点
   `addTrace()`（plan-player-io.ts:701-711）只把 `stateSignature` 换成 `sigHash`，其余键一律存活。
   仍按原计划在实现后跑一次 `_iter-1` 的臂确认 `plan_trace.json` 里 `spend` 键存在（预期直接通过）。

---

## §7 配置通道（实验用法，零计划文件改动）

`plan:batch` config JSON 顶层新增可选键 `spendGate`，**完全照 `searchGate` 的四处改法**
（`batch-runner.ts:92` 定义 / `batch-runner.ts:363` 的 `PLAN_BATCH_CONFIG_KEYS` 白名单 /
`batch-runner.ts:754` 透传 / `cli/run-plan-batch.ts:149-151` 形状校验 + `:260` 透传）：

```jsonc
{
  "planFile": "packages\\gi-agent\\output\\attribution-testdata\\_iter-1\\plan.json",
  "opponent": { "type": "baseline" },
  "opponentDeckCode": "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA",
  "games": 6,
  "seedBase": 10000,
  "alternateFirstPlayer": true,
  "concurrency": 4,
  "gameVersion": "v6.3.0",
  "traceSignatures": "lean",
  "outDir": "packages\\gi-agent\\output\\attribution-testdata\\_audit-infra\\run-iter-1-spend",
  "spendGate": {
    "enabled": true,
    "triggers": { "zero_value_choice": true, "unreachable_high_value": false, "tuning_unjustified": false, "tree_fallback": false, "dominance": false },
    "killBonus": 3,
    "maxTunings": 2
  }
}
```

对照臂 = 同一 config **删掉 `spendGate`**（或 `"enabled": false`）；两臂 trace 除 `spend` 键外应逐字节一致。

**注意两点**：

1. `planFile` 指向 **`_iter-1/plan.json` 原文**（其 `fallback.policy = "conservative"`），
   **不要**用 `_audit-infra/plan-iter-1-fb-baseline.json`——那份被改成了 `baseline`，
   会与 INFRA-DIAGNOSIS 的 R1 基准读数（囤骰 49 / 24）混淆。本方案**不修改也不复制计划文件**，
   直接引用原文即可（只读）。
2. `outDir` 与 `planFile` 都用**仓库根相对路径**。两种写法等价：
   `output/attribution-testdata/…`（仓库根的 `output/` 是**指向 `packages/gi-agent/output/` 的 symlink**）
   与 `packages/gi-agent/output/attribution-testdata/…`。既有 `_iter-1/batch-config.json` 用的是前者、
   既有 `_audit-infra/batch-iter-1-fb-baseline.json` 用的是后者——**两者都对**，照抄任一份即可。

---

## §8 分阶段实施

### P0 — 当前实现复现（零代码，先做）

**目的**：确认你现在手里的数就是 INFRA-DIAGNOSIS 的数（否则后面所有增量都无基准）。

1. 复制 `output/attribution-testdata/_iter-1/batch-config.json` →
   `_audit-infra/batch-iter-1-base.json`，把 `planFile` 指向 `_iter-1/plan.json`、
   `outDir` 换成 `_audit-infra/run-iter-1-base`，**不加 `spendGate`**。
2. `cd packages/gi-agent && pnpm plan:batch output/attribution-testdata/_audit-infra/batch-iter-1-base.json`
3. 用现成的探针复算囤骰：`pnpm exec gnx output/attribution-testdata/_audit-infra/probe-actions.ts --run-dir <run> --only-fallback`
   （该探针会重算每个 trace 点的**全量** legal slate + `cost=`，是本方案唯一的读数入口。）
4. **期望**：fallback 全 declareEnd、囤骰 ≈ 49（iter-1）。对不上就先别往下做。

### P1 — 纯函数规划器 + 单测（可独立验收，不接入）

文件：

1. **新建** `src/runtime/plan-oneshot/spend-planner.ts`
   - `effectiveDamage`（§4.2）、`demandOf(action)`（剔 ENERGY/LEGEND 的需求多重集）、
     `payableOf(demand, dice)`（薄包 `checkDice`）、`planSpend`（§3.2 四步）、
     调和可达性 `reachableAfterTunings(dice, k, active, handCount)`。
   - **`checkDice` 从 `@gi-tcg/utils` import**（`packages/utils/src/dice.ts:124`），
     **不要重写支付逻辑**（它处理 `ALIGNED` 同色费的整组判定与 `ENERGY` 跳过，见 `dice.ts:129-149`）。
2. **新建** `src/runtime/plan-oneshot/spend-planner.test.ts`
   - 价值：溢出 clamp（5 伤打 2 血 ⇒ 2）、多击同目标递减、斩杀加 `killBonus`、无伤害 preview ⇒ 0。
   - 需求：`ENERGY` 不计入 `demand`；`ALIGNED` 同色费经 `checkDice` 正确判定。
   - 选择：`V* > 0` 取 max；同分取骰数少者；再同分取 index 小者。
   - 弃权：`V* == 0` 且无可达目标 ⇒ `choiceIndex === null` + `reason === "abstain_no_objective"`。
   - `effectless` 候选永不入选（沿用 fallback c4 的避让口径）。
   - never-throw：空 slate / `activeElement === null` / 畸形 `requiredCost` ⇒ 弃权不抛错。
   - **纯函数性质**：同输入两次调用结果全等；不读输入之外的任何东西（用一个"冻结"的 input 断言无副作用）。
3. **新建** `src/runtime/plan-oneshot/spend-gate.ts` + `.test.ts`
   - 照抄 `search-gate.ts` 的结构（`SpendGateTriggers` / `DEFAULT_*` / `resolveSpendGateConfig` /
     `shouldTriggerSpend`）；五条正反例 + `method` 覆盖面 + 逐条独立开关 + 默认值。

**P1 验收**：`pnpm exec vitest run src/runtime/plan-oneshot/spend-planner.test.ts src/runtime/plan-oneshot/spend-gate.test.ts` 全绿；
`pnpm exec tsc --noEmit` 本包 0 新增错误。

### P2 — 接入（配置 + 门 + trace 键）

1. **改** `src/runtime/plan-oneshot/plan-player-io.ts`
   - 选项加 `spendGate?: SpendGateConfig`（并加 `resolveSpendGateConfig` 字段，照 `:153` / `:464`）；
   - 新私有方法 `runSpendPlanner(...)`：从暴露视图建 `SpendInput`、调 `shouldTriggerSpend` + `planSpend`、
     **never-throw** 兜底（异常 ⇒ `choiceIndex: null` + note）；
   - 在 `runGatedSearch` 的**两个既有调用点**旁接入（`:967` 规则匹配分支、`:1053` 兜底分支），
     执行 **§5.1 的优先级**（spend 先、弃权再 search）；
   - `addTrace` 落 `spend` 键；**被改写时不置位 `sets`/`setsTurn`**（照 `:999` 的既有写法）。
2. **改** `src/runtime/plan-oneshot/trace.ts`：加 `PlanTraceEntry.spend` + `add()` 的三处（§6.1）。
3. **改** `src/runtime/plan-oneshot/batch-runner.ts` + `cli/run-plan-batch.ts`：四处配置通道（§7）。
4. **改** `src/runtime/plan-oneshot/index.ts`：导出 `planSpend` / `effectiveDamage` / `shouldTriggerSpend` / 类型。
5. **新建** `src/runtime/plan-oneshot/plan-player-io-spend.test.ts`
   - gate off / 未触发 / 弃权 ⇒ trace `spend` 键省略（**逐字节回归**，照 `plan-player-io-search.test.ts` 的写法）；
   - 四条 never-throw（视图缺字段 / `activeElement` 缺失 / 畸形候选 / 规划器抛错——用 mock 注入）；
   - `agreedWithTree` 真假两态；
   - **优先级**：两门同开、规划器接管 ⇒ **不跑 search**（可用 spy 断言 search 未被调用）；
     规划器弃权 ⇒ search 照常接管。
6. **可选（只读面）**：`cli/evidence-extract.ts` 的 `formatChosen` 不必改（`chosen` 形状未变）。

**P2 验收**：off 臂 trace 与 P0 臂**逐字节一致**（`diff -r` 两个 run 目录，忽略墙钟字段即可；
若不一致必须定位到具体键）。

### P3 — 第二臂：真背包（`unreachable_high_value`）

**只有 P1/P2 的 `zero_value_choice` 读数出来之后再做。** 内容：

- 打开 `unreachable_high_value`：`V* == 0` 且 ∃ `k ≤ K` 能解锁 `value > 0` 的目标 ⇒ 本拍调和。
- 调和的**弃牌选择**：优先级 = ① 匹配到该规则 `then.discard.prefer`（已实现，`action-match.ts:645`）；
  ② defId **不在树里被任何规则引用**的手牌；③ 手牌**副本数 ≥ 2** 的那张（`duplicates_only` 口径）。
  **不引入新的牌价值表**——若这三条都选不出，弃权（不接管），不要猜。
- `tuning_unjustified` 同时打开（此时才有资格判"这次调和没用"）。

### P4 — 读数与归因

`output/attribution-testdata/_audit-infra/` 下新增（沿用现有文件风格）：

- `batch-iter-{1,3}-spend.json` + `run-iter-{1,3}-spend/`（实验臂）
- `spend-report.md`：两臂 × 两代（`_iter-1` / `_iter-3`）的四格读数，**至少含**：
  | 读数 | 取数 |
  |---|---|
  | 囤骰数 / 均值·局 | 复用 `analyze-fallbacks.py`（declareEnd 时的 `dice` 列求和） |
  | declareEnd 次数 | 同上 |
  | `spend` 接管点计数 + `reason` 分布 | 从 trace 的 `spend` 键聚合 |
  | `agreedWithTree = false` 的比例 | 同上（**这是"树本来就已经对了多少"的天花板读数**） |
  | `bestPayableValue` 分布 | 同上（> 0 是机械事实，不是策略判断） |
  | `fallbackRate` / `coverage` | 同上，**但必须在报告里标注"跨 policy 不可比、不是质量读数"**（INFRA-DIAGNOSIS.md:185） |
  | 胜率（n=6） | 同 config 同 seedBase；**只能写方向性，不得写"更强"** |

### P5 — 验收（机械判据，写进报告）

1. gate off ⇒ trace 逐字节不变。
2. 规划器接管点的 `bestPayableValue > 0` 比例 = **100%**（这是 §3.2 的前置条件，机械可验）。
3. 实验臂囤骰数 **严格小于** 同基准的 49 / 24。
4. `agreedWithTree` 分布公开（若 `false` 占比极低，说明树的 fallback 早就不常落在这个形态上 ⇒ 直接报"无可改"）。
5. `pnpm exec tsc --noEmit` 本包 0 错误；`pnpm exec vitest run src/runtime/plan-oneshot src/mcts` 全绿。
6. **报告里必须显式声明**：本方案动的是 `declareEnd` / 无理由调和这两类**零收益的结束动作**，
   **没有**也不打算改成"逐拍最优化"。

---

## §9 参数表与待裁定项

| 参数 | 含义 | 建议默认 | 谁定 |
|---|---|---|---|
| `enabled` | 总开关 | `false` | 实现（默认关是纪律） |
| `triggers.zero_value_choice` | 主触发 | `true` | 实现 |
| `triggers.{unreachable_high_value,tuning_unjustified}` | 第二臂 | `false` | operator（先看 P0/P2 读数） |
| `triggers.{tree_fallback,dominance}` | 保留位 | `false` | **operator**（`tree_fallback` 是路线 A 试过的面） |
| `killBonus` | 斩杀附加值 | **3**（待扫） | **operator / 需你裁定** |
| `maxTunings`（`K`） | 单点允许的调和次数 | **2** | **operator / 需你裁定** |
| `minValueForOverride` | 接管的 `V*` 下界 | `1`（即 `> 0`） | 实现 |

**需要裁定的两个策略参数（不是工程参数）**：

1. **`killBonus` 取多少**：它决定"3 骰打 2 伤但斩杀"与"1 骰打 3 伤"之间怎么选。
   太大会为斩杀过度花骰，太小会错过斩杀线。建议先跑 `killBonus ∈ {0, 3, 6}` 三臂看囤骰与接管点构成，
   再定稿；**不要凭直觉定**。
2. **`K` 取多少**：它决定"愿意用几张手牌去买可达性"。手牌的价值（尤其关键牌）**不在本规划器的目标函数里**，
   所以 `K` 本质上是一个**保守度旋钮**。建议从 `2` 起。

---

## §10 风险与已知反例（**先读这节再动手**）

### 10.1 路线 A 已经试过"在 fallback 点用求解器改写树的选择"，结果是**负的**

`docs/records/archived/feature/2026-09-30-route-a-gated-search.md:4-10` 的终审读数（两批零 LLM 验证）：

- P0（250ms 预算 + 三触发，**含 `tree_fallback`**）门控侧 **ΔWR −29.2pp**；
  机制 = **预算 100% 截断 + HP 叶值无信息**；
- 预算修到 5000ms 后单调回升 −29.2 → −20.8 → **−8.3pp（与纯树对照臂完全同值）**；
- 结论：**搜索框架洗清，瓶颈定格在叶值质量**（`topQ` 中位 0.500、访问近均匀 ⇒ 分不开候选）。

对本方案的三条硬约束：

1. **不要**把"打开 `tree_fallback` 触发面"当成免费的增益来源——它已经被证伪过一次。
2. **不要**写任何"改写但没有证明"的逻辑：没有信息的改写 = 用掷骰子替换树的信息 ⇒ 净损失。
   §3.2 Step 3 第三条的**弃权**与 §5 的"只动零收益的结束动作"就是这条教训的直接产物。
3. **叶值质量是历史瓶颈**——本方案的价值函数（有效伤害 + 骰子需求）**恰好是路线 A 复活所需的那个方向**
   （`hpLeaf` 的自述局限："纯 HP 代理对充能进度 / 手牌资源 / 骰子无感"，
   `src/mcts/heuristic-leaf.ts` 头注）。**但那是后续项**：先证明确定性规划器本身有增益，再谈把它接成 ISMCTS 叶值。

### 10.2 不要把规划器藏进 `candidateTieBreakScore`

若把资源算术做进 tie-break（`action-match.ts:639`），trace 会写"规则 p32 匹配到"而实际是规划器选的，
**归因链断掉**（你辛苦建的"树是决策来源、可学习可归因"就没了）。必须走 §6 的 `spend` 键，
与 `search` 键同一纪律。**这是本方案最重要的一条工程纪律。**

### 10.3 指标反转

`fallbackRate` / `coverage` 在**两种 policy 之间不可比**（INFRA-DIAGNOSIS.md:185：换 policy 后
fallbackRate 13.8%→32.3%、coverage 85%→67%，而囤骰 49→1、胜率上升）。
规划器会**增加** fallback 点的动作数、**减少** declareEnd ⇒ 这两个读数会朝"更差"的方向动。
报告里必须标注；**不得**把它们当质量端点。

### 10.4 n=6 的胜率

既有纪律：`opponent = baseline`（同一个弱启发式）、n=6 ⇒ 胜率既无分辨力也不是质量代理。
**只报方向性**。真端点用 §P5 的机械判据（囤骰数、`bestPayableValue > 0` 比例）。

### 10.5 oracle-free 边界

规划器只读：己方骰面、己方手牌、对手**角色** HP、引擎给的候选列表——
这些都在 `exposeState` 的玩家视野内（`fields.ts` 的字段词表就是同一口径）。
**不得**读对手手牌 / 牌库 / 对手骰面，**不得**回算 oracle，**不得**写计划或反思产物。
它可以读内部 `GameState`（若暴露视图不够），但只能读**己方骰面 / 己方手牌 / 公开角色状态**，
并且必须在测试里钉住"不读对手手牌"。

### 10.6 其它已知坑

| 坑 | 后果 | 对策 |
|---|---|---|
| `costOf` 含 `ENERGY`（`plan-player-io.ts:2008`） | 拿它当"骰子重量"会把充能费折算成骰子 | `demand` 必须**显式剔除** `ENERGY`/`LEGEND`；充能单独判（`energy` 字段） |
| `dice.total >= N` 不表达**构成** | 同色费（`ALIGNED`）系统性假阴性（INFRA-DIAGNOSIS.md R6，`field-reference.md` 自己也写了） | **一律用 `chooseDice`（dice.ts:29）做可付判定**；`checkDice` 只校验已选子集（且只跳 ENERGY 不跳 LEGEND），不能拿整池当 `chosen`；不要用计数比较 |
| 调和的骰面由**引擎**决定（`core/src/utils.ts` 的 `findLast(非目标元素且非万能)`） | 规划器只能算"需要几次"，不能指定"弃哪一面" | `reachableAfterTunings` 要按引擎口径模拟：**优先消耗非目标、非万能的面** |
| 调和可**连续**使用（规则里没有次数上限） | 别把 `K` 当规则配额；它是**手牌预算** | `K` 只出现在规划器的成本里，**绝不写进树/schema** |
| `plan:validate` 不跑 `lintPlan` | "OK ≠ 树没坏" | 本方案不动计划，无需关心；但别顺手改树 |
| 行尾 / sha 重钉 | 本方案**不改提示词** ⇒ **不触发** `plan-prompts.test.ts` 的 14 条 sha16 重钉（钉的是合并后的系统提示词全文，非单个 .md） | 若你决定在 `author-system.md` 加一句"不要在树里写骰子算术"，则必须重钉 |
| `packages/gi-agent/AGENTS.md` 非法 UTF-8 | `read` 工具拒读（byte ~12968 被截断的 3 字节序列）；交付 #14 无法直接编辑 | 编辑前先用字节级方式修复该处（见 §8 P4 前置步骤） |
| 本机 Python heredoc 会吞中文/转义 | 临时脚本静默错 | 临时脚本写成**文件**（以 ASCII 编写）再跑；放 `_audit-infra/` 并在用后删除 |

---

## §11 边界（刻意不做）

- **不做**逐拍最优化（这会等于用规划器替换树 ⇒ 归因面全丢，且 §10.1 已证明改写必须有证明）；
- **不做**计划文件 / 提示词 / schema 的任何改动（⇒ 跨代可比性完好）；
- **不做**跨决策点记忆 / 复用（`planStateSignature` 不动）；
- **不做**多步伤害序列的求和（§坑 2：不可靠）；
- **不覆盖** opening 四类与 `selectCard`（与 `script`/`search` 同口径）；
- **不接**树先验、neural leaf、树蒸馏（那是路线 A 的复活项，不是本方案）。

---

## §12 交付清单（文件级）

| # | 文件 | 动作 |
|---|---|---|
| 1 | `src/runtime/plan-oneshot/spend-planner.ts` | 新建（纯函数） |
| 2 | `src/runtime/plan-oneshot/spend-planner.test.ts` | 新建 |
| 3 | `src/runtime/plan-oneshot/spend-gate.ts` | 新建（纯函数，照 `search-gate.ts`） |
| 4 | `src/runtime/plan-oneshot/spend-gate.test.ts` | 新建 |
| 5 | `src/runtime/plan-oneshot/plan-player-io.ts` | 改（选项 + `runSpendPlanner` + 两处接入 + `addTrace`） |
| 6 | `src/runtime/plan-oneshot/plan-player-io-spend.test.ts` | 新建（off 逐字节 + never-throw + 优先级） |
| 7 | `src/runtime/plan-oneshot/trace.ts` | 改（`spend` 键 + `add()` 三处） |
| 8 | `src/runtime/plan-oneshot/batch-runner.ts` | 改（配置通道两处） |
| 9 | `src/runtime/plan-oneshot/cli/run-plan-batch.ts` | 改（形状校验 + 透传） |
| 10 | `src/runtime/plan-oneshot/index.ts` | 改（导出） |
| 11 | `output/attribution-testdata/_audit-infra/batch-iter-{1,3}-{base,spend}.json` | 新建（4 个臂 config；**计划文件只读引用 `_iter-{1,3}/plan.json`，不复制**） |
| 12 | `output/attribution-testdata/_audit-infra/spend-report.md` | 新建（读数报告） |
| 13 | `packages/gi-agent/docs/oracle-free-harness-metrics.md` | 改（新增一节，记录本次机制与读数口径） |
| 14 | `packages/gi-agent/AGENTS.md` | 改（`plan-oneshot` 结构条款追加 `spend-planner` / `spend` 键） |

---

## §13 一页速查

```bash
# 0) 基线复现（零代码）
cd packages/gi-agent
pnpm plan:batch output/attribution-testdata/_audit-infra/batch-iter-1-base.json
pnpm exec gnx output/attribution-testdata/_audit-infra/probe-actions.ts \
  --run-dir output/attribution-testdata/_audit-infra/run-iter-1-base --only-fallback

# 1) 单测（P1 只碰两个新文件）
pnpm exec vitest run src/runtime/plan-oneshot/spend-planner.test.ts src/runtime/plan-oneshot/spend-gate.test.ts

# 2) 类型
pnpm exec tsc --noEmit

# 3) 全量（改完 plan-player-io / trace 之后）
pnpm exec vitest run src/runtime/plan-oneshot

# 4) 实验臂 + 逐字节回归（P2 之后）
pnpm plan:batch output/attribution-testdata/_audit-infra/batch-iter-1-spend.json
diff -r output/attribution-testdata/_audit-infra/run-iter-1-base \
        output/attribution-testdata/_audit-infra/run-iter-1-spend | head
```

**开工第一件事**：跑 P0，确认囤骰 ≈ 49 / 24。
**写完第一版后第一件事**：跑 §P5 判据 2（接管点 `bestPayableValue > 0` = 100%）。
**任何时候都不要**：把规划器塞进 `candidateTieBreakScore`，或打开 `tree_fallback` 触发面当作增益来源。

## Alternatives considered

- 路线 A「在 fallback 点用求解器改写树的选择」：已实证为负收益，见 §10.1。
- 把规划器藏进 `candidateTieBreakScore`：会破坏评分口径，见 §10.2 与 §13 的禁令。
- 刻意不做的边界（`tree_fallback` 触发面等）：见 §11。
