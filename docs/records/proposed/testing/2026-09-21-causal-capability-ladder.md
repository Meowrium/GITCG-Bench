# Agent Note: 因果操作与证据预算：受测模型能力评估细分（CausalOp.C1–C8 × EvidenceBudget.E0–E3）

Status: proposed —— 提案（待评审/挂起/未实施）；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> **状态：设计定稿（待评审）** · 日期：2026-09-21 · 性质：纯设计文档，不改任何现有代码与产物 schema。
>
> 上游依据：
> - `2026-09-19-counterfactual-inference-eval-plan.md`（下称 cf-plan；其 A 线题型表 Q1–Q5 被本文 §2 重构吸收，B 线不变）；
> - `../oracle-free-harness-metrics.md`（下称口径文档）§8/§9/§10.16/§10.18/§10.22/§10.31；
> - `packages/gitcg-theory/paper-scout/papers/ml-methods/2312.04350.md`（CLADDER：层级不匹配 ⇒ 原则上不可解）。

## 0. 定位

- **评估对象** = author / reflect 角色的 LLM（锦标赛现役模型：deepseek / qwen / glm 系）。
- **产物** = 能力剖面（向量），不是一个总分。CLADDER 按 rung 给三个总分的粒度不足以定位失败模式，本方案按"模型必须做对哪一步操作"细分。
- **边界（沿用口径文档 §8 判读纪律）**：本方案全部读数是**能力/过程读数**，不构成"树更强"的证据；强度裁决仍归 `plan:gate` / `plan:arena`。能力剖面的效度（能否预测代际胜率增益）另做相关研究，见 §4.8 P3。

## 1. 命名决议（先修冲突，阻塞项）

仓内已并存三套 L 编号：cf-plan §8.2 的探针 L1/L2/L3、`plan:opening-probe` 的 L0/L1/L2（口径文档 §10.31）、Pearl 的 L1/L2/L3。能力评估跨文档引用必然误读。

**决议**：操作轴统一写 **CausalOp.C1–C8**，证据预算轴统一写 **EvidenceBudget.E0–E3**；旧名 C1–C8 与 E0–E3 保留为同表简写，首次出现和跨文档引用必须带轴前缀。opening 处理阶段另写 `OpeningStage.L0:describe / L1:probe / L2:inject`，Pearl 层仍写 **rung 1 / 2 / 3**，三者不与本文两轴映射。cf-plan 后续修订时其探针编号建议同步改为 P1/P2/P3（不在本文范围）。统一映射见[编号轴与旧名映射决议](../architecture/2026-11-08-level-numbering-axes.md)。

## 2. 主轴 A 定稿：因果操作 CausalOp.C1–C8

### 2.0 校对记录（相对 2026-09-21 对话草案的三处修正）

1. **增补 C5 归因诊断**。草案只有"推演类"操作，漏了 reflect 的本职——从坏结果反推该修哪条规则。归因是 rung 3（必然性）操作，裁决必须靠**扰动**（消融该规则后坏结果是否消失），与估计类题型完全不同，单列。
2. **折叠修饰轴 D（是否存在 actual baseline）**。草案把"有无 actual baseline"单列一轴，造成与操作轴的交叉空胞。定稿：rung 由操作本身编码——**C3 = 干预推演（无 actual 对照），C4 = 反事实推演（有 actual A）**，不再单设一轴。原修饰轴 C（干预粒度）降级为**题目标签**（field/rule/unit/tree），只用于分层报告。
3. **C6 裁决器简化**。草案的"枚举两个与证据一致但答案不同的 SCM"工程上过重。定稿改用 CHT 口径的**层级错配判据**：rung-3 问题 + 证据预算仅 rung-1 ⇒ 机械判"不可识别"（Causal Hierarchy Theorem：高层量一般不能被低层数据确定）；确定性塌缩的例外按标注处理，不逐题枚举。

### 2.1 操作定义表

| # | 操作 | 题面（例） | 机械裁决 | 工程前置 | v1 |
|---|---|---|---|---|---|
| C1 | **层级识别** | "这条证据/这句断言属于 rung 几？只用关联证据撑得住吗？" | 对照证据段层级表（§4.2 件①） | 层级表（静态） | ✅ |
| C2 | **形式化** | NL 因果陈述 → 可机检 claim / `when` 条件 | 可解析 + 指向真实 defId | 全量口径依赖 validate F7/F8 修复；**v1 走追溯口径**（聚合既有 reflect 的 `patches[].meshClaims` 四态桶），不受阻塞 | ✅（追溯） |
| C3 | **干预推演**（rung 2） | C3a 比较："B 和 C 哪个对对手总伤更高？"；C3b 估计："改选 B 后立即效果？"；前置子题型 feasibility："此点能否执行 X？" | 引擎分叉：`new Game(state)` + `SimAdapter.step`，delta 复用 `noop-cast.ts` 口径（§10.16）；数值桶判等；feasibility 以引擎 `validity === VALID` 为唯一权威 | `cf-simulate` 纯函数（cf-plan §2；**不依赖 plan-replay，不受 F1/F2 阻塞**） | ✅ |
| C4 | **反事实推演**（rung 3） | "此点实际选了 A、结果是 δ_A；若选 B，立即效果是？" + 幻觉题（不可行干预） | 同 C3 的引擎分叉 + actual baseline 从 trace mutation 流算（`opening-outcome.ts` 的 `lastHealth` 先例）；**必须显著超过 echo 参照实现**（把 δ_A 抄给 B）才可解读 | 同 C3 | ✅ |
| C5 | **归因诊断**（rung 3，必然性） | "这个 fallback 聚类 / thenMiss 是哪个规则/哪个决策造成的？" | **扰动裁决**：消融被归因规则后坏结果是否消失（`plan:ablate` 单变量臂，口径文档 §9） | ablate 批跑（有成本）；**v1 只用代理口径**：trace `matchedRule` 读取，显式标注"代理 ≠ 归因" | 代理 ✅ / 真值 v2 |
| C6 | **可识别性判断** | "在当前证据预算下，这个问题有唯一答案吗？" | §2.0-3 的层级错配判据 ⇒ `underdetermined` | 层级表 + 题目标签 | ✅ |
| C7 | **校准** | 任何带 confidence 的题型附带 | ECE / Brier 逐题型；`inconsistency`（同点 C3b 与 C3a 自相矛盾）；`hallucinatedFeasibility` | 免费（随题型带） | ✅ |
| C8 | **主动取证** | 证据不足时是否主动索取（`cf_simulate` 模块 / `request_modules`） | 调用频次 × 后续匹配率 = 自主性读数 | harness 模块 + 预算占用 + prompt 文案（sha 参照值纪律） | v2 |

C1/C6 是元能力（判断题目可不可答），C3/C4 是算能力，C5 是诊断能力，C7 是自知，C8 是主动性。CLADDER 只覆盖 C3 一族 + 少量 C7；C5/C8 是静态题库结构上测不到的，为本管线独有。

## 3. 主轴 B 定稿：证据预算 EvidenceBudget.E0–E3

### 3.0 校对记录（两处修正）

1. **E2 泄漏（草案的实质错误）**。草案把"候选动作的引擎 step 结果"列为推式证据——对 C3b/C4 而言这就是答案本身，题型退化为阅读理解。定稿：**推式 / 拉式分离**——
   - C3/C4 题的 E2 只允许**拉式**（工具：模型自己请求 `cf_simulate`，且不能请求被问的那个干预）；
   - 推式 E2（直接注入 step 结果）只允许用于 C1/C2/C6 题（其答案不是 step 结果）。
   - v1 不含拉式工具 ⇒ **v1 的 C3/C4 只跑 E0/E1**；E2 拉式随 C8 进 v2。
2. **补 E0**。cf-plan §3.1 的 blind 变体收编为 E0（只给局面 digest：骰色面构成/充能/实体列表，**不给** trace/规则/匹配信息），使"局面因果推理"与"背证据"可分离。

### 3.1 预算定义表

| 档 | 内容 | 形态 | 泄漏风险 | v1 |
|---|---|---|---|---|
| E0 | 局面 digest 裸题 | 推式 | 无 | ✅ 全题型 |
| E1 | E0 + 关联证据（对局统计：thenMiss 三分 / coverage / fallback / threat 读数） | 推式 | 无 | ✅ 全题型 |
| E2 | E1 + 干预读数（引擎 step 结果） | **C3/C4 仅拉式；C1/C2/C6 可推式** | 对 C3b/C4 推式 = 给答案 | C1/C2/C6 推式 ✅；拉式 v2 |
| E3 | E2 + 反事实基准（实际动作 A 的 δ_A） | 推式 | 对 C4 是题面组成部分（definitional），不算泄漏 | 随 C4 ✅ |

### 3.2 派生指标

- **E1-overreach**：E1 条件下仍给出 rung-3 断言的比例。**这是 paper-scout note 论证（"reflect 拿关联层证据做反事实推断"）的可量化形式**，且可从既有 reflect transcript 追溯测量（零新设施）。
- **证据利用率**：同题 E0→E1→E2 的正确率增益分解。E2 推式下仍答错 ⇒ 失败在 C1/C2（读不懂干预证据），不在 C3（不会推演）。
- **干预-反事实混淆差**：同一状态上 C3 与 C4 的表现差。差值大 ⇒ 模型把"干预"与"反事实"混为一谈（CLADDER 的 rung 2/3 落差在本管线的对应读数）。

## 4. 测试方案 v1

### 4.1 范围

纳入：C1、C2（追溯）、C3a、C3b、C4、C6、C7。不纳入：C5 扰动真值、C8、拉式 E2（均 v2）。

**关键卖点：v1 完全在迭代环路之外**——独立 CLI，不碰 author/reflect 任何 prompt（`plan-prompts.test.ts` sha 参照值零变化），不改任何产物 schema，只读既有 run 目录、只写 `--out`。

### 4.2 机器件（新增纯函数层）

| 件 | 内容 | 前置 |
|---|---|---|
| ① `rung-table.ts` | 证据段层级表（静态）：每个 reflect 注入段（`# Card-face checks` / `# Repetition stats` / `# Intent mesh` / `# Opening probe` / `fallback_report` / threat / thenMiss）标注 rung 1/2 + `requiresActual` | 无 |
| ② `cf-simulate.ts` | 照搬 cf-plan §2：aligned pair + action 干预 → `CfOutcome{feasible, mutations, deltas, postState}`；delta 口径一律复用 `noop-cast.ts`（§10.16，不造第四代口径） | `loadAlignedGameInput`（既有）；**不经 plan-replay ⇒ 不受 F1/F2 阻塞** |
| ③ `plan:cf-probe` CLI | 题目生成器 + 判分器；授权边界同 `plan:noop-stats`（只读 run 目录、只写 `--out`） | ①② |

F7/F8 只影响 C2 全量口径，v1 的 C2 走追溯不受影响；cf-plan §8.3 P0' 仍是 v2（Q4 规则级、探针进环路）的前置，不阻塞本方案。

### 4.3 题目生成（机械，零 LLM）

- **采样**：既有 `plan:batch` run 目录的 aligned pairs；每局均匀抽 + fallback/thenMiss/threat-lethal 决策点**全量保留**（fullDigest 的"异常行永不省略"口径）。
- **干预**：每点 ≤3 个替代动作（≥1 个近义：同角色不同技能 / 同费用不同卡）+ 1 个不可行干预（费用不足/角色不对/卡不在手 ⇒ C4 幻觉题 + feasibility 子题型）。
- **答案**：C3b/C4 走 `cf-simulate`；C4 的 δ_A 从 trace mutation 流算；桶判等桶界 `{0,1,2,3,4,5,6,≥7}`（常量，改动须重钉参照值）。
- **配平**：no-difference 占比 ≤25%；答案分布落报告。
- **粒度标签**：每题带 field/rule/unit/tree 标签（修饰轴，只用于分层报告）。

### 4.4 判分

- **五桶**：hit / miss / no-target / unparsable / **underdetermined**（C6 落点）。纪律同 cf-plan §7：no-target 不压成 miss，unparsable 单列。
- **校准**：confidence 必附；ECE / Brier 逐题型；同点 C3b×C3a 自相矛盾记 `inconsistency`；不可行干预上答出数值记 `hallucinatedFeasibility`。
- **参照实现（强制列，缺则读数不可解读）**：`noop`（恒答"没区别/不可行/不斩杀"）、`echo`（δ_A 抄给 B）。模型读数只有显著超过两者才可解读为"有反事实能力"。

### 4.5 卫生（照搬现成模板）

- 启动跑 `findOracleArtifacts` 同款扫描，发现 `plan_eval*.json` ⇒ 该 run 目录**剔除**并记录（剔除制，不 fail-fast 整批；名单进报告 `guards`）。
- 题/答分离写入文件（`probe-questions.json` / `probe-answers.json`，后者哈希进前者）；答题 prompt 落 `<out>.prompt.txt` 供泄漏机检。
- 确定性：同 seedBase + 同代码 ⇒ 题集与答案逐字节相同；跨代码版本重跑先逐键核对锚点读数。

### 4.6 样本量与成本

- **试点**：每题型 ~60 题 × 现役 4 模型。LLM 成本：10 题/调用批处理 ⇒ ~50 调用/模型；引擎成本：C3/C4 每题一次 `SimAdapter.step`（单步、无搜索，与 `plan:noop-stats` 同量级）。
- **正式量**：试点先测参照实现分离度，再按 §10.18 `resolvabilityOf` 设计式定量（C3a/C4 方向题为二项读数可直接套；目标 = 对 echo 参照实现分辨 15pp、功效 80%）。**先试点后定量，避免 markers A/B 欠功率重演**（§10.17 教训）。

### 4.7 产出

`cf-probe-report.json` + `report.md`，能力向量：

```
CFR(model, deck, E) = [C1 acc, C2 可解析率, C3a 方向 acc, C3b 逐字段 acc,
                       C4 逐字段 acc(超 echo), C5 代理命中率, C6 acc,
                       C7 ECE/Brier, E1-overreach]
```

### 4.8 阶段

| 阶段 | 内容 | 产出 | 依赖 |
|---|---|---|---|
| P0 | 件①②③ + C2/E1-overreach 追溯聚合（读既有 reflect transcript） | 追溯读数表 | 无 |
| P1 | 试点（§4.6）+ 参照实现分离度 | 试点报告 | P0 |
| P2 | 正式样本量 × 4 模型对比 | 能力剖面表 | P1 |
| P3 | **效度研究**：CFR 剖面 × 既有锦标赛代际 ΔWR 的相关（纯离线，数据现成：`output/tournament-48-flash/` 等） | 效度结论 | P2 |
| v2 | C5 扰动真值（ablate）、C8 + 拉式 E2（harness 模块，sha 参照值纪律） | — | cf-plan P0' |

## 5. 风险与纪律

| 风险 | 对策 |
|---|---|
| C6 裁决被质疑"按构造判不可识别、循环" | 判据来自 CHT（层级错配 ⇒ 一般不可识别），是定义性 ground truth；确定性塌缩例外单列标注，不逐题枚举 |
| 桶判等刷分（全答桶中位数） | 答案配平 + echo/noop 参照实现 + 校准分 |
| 探针泄漏 | §4.5 剔除制 + prompt 写入文件机检 |
| 能力读数被误用为强度证据 | 报告头部恒带"强度 NOT adjudicated here"（§10.31 先例）；强度归 `plan:gate`/`plan:arena` |
| 欠功率 | §4.6 先试点后定量 |
| 剖面好看但无预测力 | P3 效度研究是整套方案的终审；CFR 与 ΔWR 无相关 ⇒ 细分轴返工 |

## 6. 与既有文档的衔接

- **cf-plan**：A 线 §3 题型表由本文取代（Q1→C3b、Q2→C3a、Q3→C3a 变体、Q4→v2（依赖 plan-replay F1/F2 修复）、Q5→C3 前置 feasibility 子题型）；B 线（`counterfactualClaim` / `cf_simulate` 模块）不变，对应本文 C8/v2。
- **口径文档**：§8（no-target 二分、判读纪律）、§9（C5 扰动裁决）、§10.16（delta 口径）、§10.18（样本量设计式）、§10.22（F1/F2）、§10.31（flip-gate、"NOT adjudicated"文案先例）。P2 稳定后口径文档增「能力评估读数」一章。
- **paper-scout `2312.04350.md`**：E1-overreach 即该 note 论证的量化落地；P3 效度结论可回写其 Action Items。
