# Agent Note: 从 arena 两两矩阵到混合均衡：meta-solver / exploitability 现状核查与最小落地（零新对局）

Status: proposed —— 提案（待评审/挂起/未实施）；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> **状态：设计草案（待评审）** · 日期：2026-10-08 · 性质：现状核查 + 设计；**不改任何现有代码与产物 schema，不新增 harness 读数口径**
>
> 上游依据：
> - `../oracle-free-harness-metrics.md`（下称**口径文档**）§8 判读纪律、§9 消融判定、§10.17 `plan:select`、§10.18 协议 v3（round-robin + Bradley-Terry + stall，`plan:arena`）、§10.19 `plan:gate`
> - 代码：`src/runtime/plan-oneshot/protocol-v3.ts`、`src/runtime/plan-oneshot/cli/run-plan-arena.ts`（756 行）
> - `packages/gitcg-theory/paper-scout/papers/population-methods/2403.02227.md`（PSRO 综述笔记；“meta-solver = Nash on the arena matrix” 一句的出处）
> - `packages/gitcg-theory/paper-scout/analysis/2026-10-02-llm-benchmark-design.md`（下称 **llm-bench-plan**；其 T1 / T4 与本方案直接重叠）
> - `packages/gitcg-theory/paper-scout/analysis/2026-09-21-nontransitivity-and-nonlinearity.md`（非传递分解 P0）
> - 文献锚（2026-10-08 新入库，均在 `paper-scout/papers/`）：`2605.10410`、`2406.10574`、`2508.11874`、`2603.10098`、`2601.22896`、`1711.00832`

## 0. 定位

- **对象** = `plan:arena` 已经产出的 **K×K 两两配对矩阵**（含逐格局数），以及由它可导出、但当前**并不存在**的两个对象：**混合解 σ（meta-solver）** 与 **可利用度（exploitability）**。
- **产物** = 一页核查结论 + 三步最小落地方案。**零新对局**：全部输入都已在既有产物里。
- **边界（沿用口径文档 §8）**：本文提出的一切都是**仪器/过程读数**，不构成“树更强”的证据；强度与部署裁决仍归 §10.19 `plan:gate` 与 §10.18 `plan:arena` 的配对胜率口径。本文**不主张** meta-solver 能提升任何代际强度。

## 1. 现状核查（逐条给证据）

| 对象 | 状态 | 证据 |
|---|---|---|
| **arena 两两矩阵** | ✅ **已实现** | `cli/run-plan-arena.ts` + 纯函数 `protocol-v3.ts`；口径文档 §10.18 |
| **meta-solver（在矩阵上解纳什）** | ❌ **无代码** | arena 的汇总是 **Bradley-Terry**（`fitBradleyTerry`）——**一维标量强度模型**，不是均衡求解器 |
| **exploitability 读数** | ❌ **无实现** | 仅作为**指标计划**出现在 llm-bench-plan 的 T1（exploitability residual）与 T5（exploitability 时间序列） |

> 口径勘误：此前口头表述「竞技场已经有 meta-solver 和 exploitability 读数」是**把设计意图说成了现有能力**。准确说法是：**有原料（两两矩阵），缺组件（meta-solver）与尺子（exploitability）**。

### 1.1 已有：arena 是「测量器」，不是「排名器 + 求解器」

照口径文档 §10.18（转引，未逐行读代码）：

- **调度**：池内**全配对** round-robin；参考可选用 `guardArenaNodes` 机械核对归属（禁止“参考 = 被测臂最弱树”）。
- **批跑**：每条配对跑**两方向**（`<a>.vs.<b>` 与 `<b>.vs.<a>`，交换先手），同 `seedBase`。
- **配对读数**：`aWins/bWins/draws/slots/decisive/aWinRate(0.5 记分)/aWinRateDecisive/deltaWR/drawRate` + **stall 表型**（`draw-dominated` / `round-cap`）。
- **汇总**：`ΔWR = (W−L)/(W+L)`（单位 pp，= `100·(2σ(θ)−1)`）；**主口径 BT = `tieMode:"half"`**，MM 迭代拟合，**Fisher 信息近似 SE** + 锚定节点，缺失方向**不得当 0 胜**，另有 `bt.decisive` / `bt.stallExcluded` 敏感性口径。
- **分辨力**：`se(θi−θj) = √(1/(K·g·w))`，`K` = 池大小、`g` = 每对每方向局数、`w = p(1−p)`。固定总预算 `N` 时 `se ∝ √((K−1)/N)` ⇒ **K 越大越贵**。
- **自定位**：`plan:select`（§10.17）是**选择器**；`plan:arena` 是**测量器**，不做选择。

**推论（本方案的立足点）**：矩阵、每格局数、每格不确定度**都已在产物里** ⇒ meta-solver 与 exploitability 的输入**不需要任何新对局**。

### 1.2 关键张力：BT 假定可传递，而项目主张七圣非传递

- BT 的目标是把矩阵压成**一维强度 θ**，这在数学上**预设了可传递性**（存在一个全局强度序）。
- 与此同时 `analysis/2026-09-21-nontransitivity-and-nonlinearity.md:138` 把「用 `plan:arena` 的两两矩阵做**传递/非传递分解**」列为 **P0**，目标是「把『七圣是非传递的』从**设计断言**变成**仪器读数**」，成本标注为**零新对局**。
- **这两件事用的是同一个矩阵、却基于对立的假设。** BT 在非传递矩阵上不会报错——它会把循环**投影**成一个线性序，而**不会告诉你损失了多少**。当前口径里**没有任何量能回答「BT 排名丢掉了多少」**。

⇒ 这正是本文要补的组件：**混合解 σ + exploitability**。它**不假定可传递**，并且能反过来量化 BT 的损失（见 §3 S2(c')）。

### 1.3 两条「已有设计意图、无代码」的记录（出处）

1. `2403.02227.md:26/28`（PSRO 综述笔记的「与我们的关联」）：
   > `before writing any meta-solver code … meta-solver = Nash on the arena matrix; population = tree generations`
   —— 原文写的是**动手写之前**，即它是实现捷径/设计意图，不是既有能力。
2. llm-bench-plan **T4（P0，纯文本，性价比最高）**：把 `plan:arena` 两两矩阵以文本给 LLM，要求计算/近似纳什混合并论证部署建议；指标 = 混合权重距离 / 支持集选择正确率 / 期望值损失；成本 = **零引擎**；空白依据 = 「用纳什混合权重给策略生成/推理能力打分」检索零匹配。

⇒ **本文与 T4 是同一件事的两侧**：T4 测「LLM 能不能当 meta-solver」，**而 T4 需要精确真值，这个真值只能由本文 S2 提供**。两者互为对照，不应各做各的。

## 2. 概念与数据流（为什么零新对局）

```
arena-report.json ──► 矩阵 A（K×K，A_ij = i 对 j 的 0.5 记分胜率） + 权重 n_ij（局数）
                         │
        ┌────────────────┴─────────────────┐
        ▼                                  ▼
  ① Bradley-Terry（现状）             ② meta-solver（本文 S2）
     θ ∈ R^K，一维强度                   σ ∈ Δ^K，混合分布
    「谁更强」                          「该以多大概率上场」
        │                                  │
        └──────────────┬───────────────────┘
                       ▼
              ③ exploitability（本文 S2）
                 给定 σ，对手换成最会针对 σ 的打法能多赚多少；= 0 即纳什
```

- **数字定义**：在两人零和下 `exploitability(σ) = ½·[u₁(BR₁(σ₂),σ₂) − u₁(σ) + u₂(σ₁,BR₂(σ₁)) − u₂(σ)]`；在一般和下同一表达式只是「离某个纳什的距离」，**必须显式指定解概念**（七圣跨卡组是一般和，同卡组镜像才严格零和）。
- **为什么零新对局**：上式的三个量**全部由 A 与 σ 决定**；σ 由 A 解出。整条链路只读 `arena-report.json`。
- **噪声如何进场**：每格 `g` 局 ⇒ 格点是二项估计。`se(θi−θj)=√(1/(K·g·w))`（§10.18）是同源量级参照；口径文档已记录「16 局镜像 MDE80 ≈ 48pp，不作数」，因此**本文所有读数必须带 g 与 stall/missing 标记一起报**。

## 3. 最小落地方案（三步，全部零新对局）

### S1｜矩阵导出（半天，纯只读）

- 从既有 `arena-report.json` 导出：`A`（0.5 记分胜率）、`n_ij`（局数）、`stall` / `missing` 标记。
- **纪律**：缺失方向不得当 0 胜（沿用 §10.17/§10.18）；两方向全缺的配对整条不进矩阵（记 `missing` + 告警），并显式报告**图的连通分量数**——BT 与纳什都需要连通。
- 产物：只写新目录 `output/meta-game/<run-id>/matrix.json`，**不改既有产物一个字节**。

### S2｜精确 meta-solver + exploitability（1–2 天）

- **求解**：零和口径用 LP（K×K，毫秒级）；一般和用支撑枚举或 PRD（投影复制者动态，仓内已有 `_simplex_projection` 类实现可参考，若不可用则退化为 support enumeration + 枚举预算上限）。
- **输出**：`σ*`、支持集、`exploitability(σ*)`。
- **三点对照（本步的真正价值）**：
  - (a) **BT-top 纯策略** → `exploitability`。**这是本项目缺的第一条非传递性仪器读数**：若 BT 排名第一的候选仍有显著可利用度，则该矩阵不可传递，BT 的线性序有**可量化的**损失。这就把 §1.2 的 P0 从「设计断言」变成「仪器读数」。
  - (b) **均匀混合** → `exploitability`（下界参照 / 朴素对照）。
  - (c) **σ\*** → 应≈0（数值自检；不为 0 则说明求解器或矩阵有问题，属**自检失败**而非发现）。
- 交付：一张「候选 × {BT θ, σ\*, exploitability}」表，附每格 g。

### S3｜LLM 臂（对接 llm-bench-plan T4，**双臂**）

- **具名版**：把矩阵以文本给 LLM（策略名/树标识可见）→ 取其 `σ̂`。
- **匿名版**：同一矩阵随机重命名（学 `2605.10410` 的 payoff 匿名化）→ 取其 `σ̂`。
- **指标**：`‖σ̂ − σ*‖₁`（L1/KL）、支持集选择正确率、`exploitability(σ̂)`、以及 T1 的**实现一致性**（模型按自己声称的分布打 N 局，经验频率与声称分布的偏差）。
- **预期依据**：`2605.10410` 在**匿名化**矩阵上准确率 34% / 18% / 2%（2×2 / 3×3 / 5×5），且 `2406.10574` 显示轻微改动知名博弈即崩 ⇒ **双臂差值 = 对已知博弈的记忆的贡献**。这正是 T4 与 T1 应当区分的两个 regime，而成本为零引擎。

## 4. 判读纪律（能证明什么 / 不能证明什么）

1. **exploitability 不是胜率**。它由矩阵定义，与 `plan:gate` 的配对胜率不是同一把尺子；不可互换，只能并列报告。
2. **BT 与纳什在可传递博弈里一致（top 相同），在非传递里分歧**。分歧本身是读数，不是 bug；报告时必须同时给 BT θ、σ\* 与两者的 exploitability。
3. **K 越大越贵**（`se ∝ √((K−1)/N)`）。矩阵稀疏（每格 g 小）时 σ\* 会不稳；g 低于阈值一律标 `underpowered`，不给点估计。
4. **零和假设要写明**：一般和下“均衡值”不唯一，exploitability 只是「离某个纳什的距离」；跨卡组读数必须注明解概念。
5. **σ\* 是仪器读数**，不构成「树更强」或「部署建议更强」的证据；部署裁决仍走 §10.19。
6. **快照要带 run id + 配置哈希**；不得用历史 sha 作等价性证据（沿用仓库既有纪律）。

## 5. 与文献的接口（PSRO 的座位分布，2026-10-08 核实）

| 座位 | 现状 | 代表 |
|---|---|---|
| **best-response oracle** | 9 篇，唯一被反复占据 | `2603.10098` CSRO（代码空间）、`2601.22896` ASRO（程序空间）、kempinski2025 PSROLM（正规形）、bachrach2025 LLM-PSRO（源头） |
| **meta-solver（运行时）** | **0 篇** | 全部 LLM-PSRO 类工作都**保留经典 meta-solver**（Nash/LP/PRD/RM+） |
| **meta-solver（离线设计）** | 3 篇 | `2602.16928`（AlphaEvolve 进化 `TrainMetaStrategySolver` → SHOR-PSRO / PM-PSRO） |
| **收益评估** | 近乎 0 | 仅 `2402.01704` 用 LLM 当 reward model |
| **种群维护 / 多样性** | 非 LLM 为主 | `2306.16884` PSD-PSRO、`2405.21027` Fusion-PSRO |

**关键判断**：meta-solver 座位不是「没人试过」，而是**库里已有实测证据说明它在“匿名矩阵”上不该坐**：`2605.10410`（匿名化后 5×5 仅 2%）与 `2406.10574`（轻微改动即崩 ⇒ 记忆而非计算）。而 **T4 用的是具名矩阵**（策略是树、有名字），这是它可能成立的理由，也正是 S3 双臂要测的那个差值。**若 S3 显示匿名版崩、具名版可用，那么结论就不是“LLM 可当 meta-solver”，而是“LLM 可当具名元博弈的解释器”——两者在论文层面的主张完全不同。**

另一条接口：`2508.11874`（LegoNE, Nature Communications）的「**提案 vs 机械证明**」分工——我们的机械检查器就是 S2 的精确解 + exploitability。凡是 LLM 提出的 σ̂，都用它判，不用另一个 LLM 判。

## 6. 成本与依赖

| 步骤 | 成本 | 依赖 | 风险 |
|---|---|---|---|
| S1 | 零对局 | 既有 `arena-report.json` | 图不连通 / 大量 `missing`（需先报连通分量） |
| S2 | 零对局 | LP 求解器（scipy/nashpy）或仓内 PRD 实现 | 每格 g 小 ⇒ σ\* 抖动；一般和需指定解概念 |
| S3 | 零引擎 + LLM API 预算 | llm-bench-plan T4 的协议与 prompt 纪律（sha 参照值） | 匿名化不足会高估 LLM 能力（须机械核对重命名无泄漏） |

## 7. Action Items

- [ ] **S1** 写只读导出脚本：`arena-report.json → matrix.json`（A / n_ij / stall / missing / 连通分量）
- [ ] **S2** 实现精确纳什 + exploitability 三点对照，先在**已有** run 上跑通（不新跑对局）
- [ ] **S2(c')** 输出「BT-top vs σ\*」的 exploitability 差 → 作为 `2026-09-21-nontransitivity-and-nonlinearity.md` P0 的**第一条仪器读数**
- [ ] **S3** 对接 T4：具名 / 匿名双臂 + 实现一致性，指标与 §3 S3 对齐
- [ ] 评审通过后，在口径文档新增一节（拟 `§10.x`）固化本文口径（**需评审，不在本草案范围**）

## 8. 边界与未验证

- 本文对 **§10.18 协议细节的转述引自口径文档**（含 BT 口径、SE、stall 判据、分辨力公式）；我**直接读的是** `run-plan-arena.ts` 的头部注释（自定位、流程三步、与 `plan:select` 的分工）与 `protocol-v3.ts` 的 BT 符号（`fitBradleyTerry` / `BradleyTerryOptions` / `BradleyTerryContrast` / `BradleyTerryResult`），**未逐行读完 756 行 CLI**。
- 我在 `gi-agent/src` 搜 `nash|纳什|exploitab|混合策略`，搜到的位置都在 attribution / rl / mcts / knowledge 等**与 arena 无关的链路**；**未发现** arena 链路内的纳什或可利用度实现。若实际存在，本文 §1 需修订。
- **未跑任何实验**。S2 的「K×K LP 毫秒级」按 K ≤ 数百的常规量级推断；实际 K 与 g 需按目标 run 的现状核对。
- 本文的核查日期为 2026-10-08；`plan:arena` 与 llm-bench-plan 若在此后变更，§1/§5 的结论需重核。
