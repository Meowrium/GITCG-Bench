# Agent Note: oracle-free harness 计数口径修复批（§10.16–§10.26）

Status: implemented

## Problem

`packages/gi-agent/docs/oracle-free-harness-metrics.md` §10.16–§10.26 是 2026-09-17 至 2026-09-19 的 11 个修复批条目。每批都带证据路径、修复前后读数对照与判据细节，是按主题追加的战记；它们与 §10 第 1–15 条同源（原文以「本节 = §10『已知计数偏差』的第 N 条」自述），但独立成节以便被 §5.x 与进度文档按 `§10.N` 直接引用。

## Decision

以下为 §10.16–§10.26 的**逐字原文**（含各自的小节标题、证据路径与判据清单；迁移时未改写、未压缩）：

### 10.16 零收益施放判据（2026-09-17）

> 本节 = §10「已知计数偏差」的第 16 条（与上面 1–15 同源；为便于被 §5.x 与进度文档按 `§10.16` 直接引用而独立成节）。事实来源：进度文档 §6.1 与 `output/decision-discipline-markers-ab-20260917/tools/{noop.py,ndne2.ts,ndne3.ts}`（逐行读源码核对，非转述）。

**判据已入库（P1-3，2026-09-17）**：纯判据 `src/runtime/plan-oneshot/noop-cast.ts`（`isZeroEffectCast` / `classifyNoopCastAction` / `noopCastDeltasOf` / `aggregateNoopCasts` / `renderNoopCastLine` / `renderNoopCastMarkdown`，30 单测）+ 读取对齐 `cli/noop-cast-io.ts`（`alignNoopCastActions` / `perspectiveSideOf` / `loadNoopCastRun`，14 单测）+ CLI `cli/run-plan-noop-stats.ts`（`pnpm run plan:noop-stats <runDir> [--out <report.json>] [--side 0|1] [--window 1|3]`；无 `--out` → JSON 打 stdout 不写入文件；**只读 runDir、只写 --out**）。实验侧 `tools/{noop.py,ndne2.ts,ndne3.ts}` 已被取代、保留为对账物（src 版与三者在真实 run 目录逐行一致：`d1-mon-t0-d7-a` 297 施放/108 零收益/36.4%、`d1-moff-t0-d1-a` 112/7/6.3%、三步窗口 delta diff=0）。

**读数定义**：`noopShare = zeroEffect / casts`（分母只含 `actionCase === "useSkill"` **且能对齐到状态快照**的条目；未对齐者按局进 `warnings` 并**剔除**，不算零收益），即"施放了技能但什么都没发生"的占比，d7 类慢速卡组的核心病征。`casts = 0 ⇒ zeroEffectShare = null`（渲染 n/a，**不得读作 0%**）。report schema：`side / perspective("per-trace"|"fallback") / mirroredGames / games / casts / zeroEffect / zeroEffectShare / unknownEnergyDelta / tempoInfoActions / tempoInfoCovered / tempoInfoShare / perTempoInfo / perSkill / perRule / perGame / guards / warnings`；`perRule` 可直接把病征归因到规则（实测 `d1-mon-t0-d7-a`：`global:46` 130 施放 / 107 零收益 = 82.3%，即 13052 刷子规则）。口径如下：
- **三种历史判据与各自污染面**（勿再混为一谈；P0-2 逐格复原定案，产物 `output/decision-discipline-variance-20260917/NDNE-RECOUNT.md`）：
  - **① 现行（修正三项式）**：有效果 = `oppHpDelta < 0 ∨ boardDelta > 0 ∨ (energyDelta > 0 且 ≠ 999 哨兵)`（`noop-cast.ts` 默认 `energyCountsAsEffect: true` 即此口径 = 已发布读数口径；`false` = 严格两项式只取前两项）。
  - **② 符号写反**：有效果 = `oppHpDelta > 0`，把**造成伤害**判成零效果（"爆发 13133 11/11 零效果"由此而来）。**污染面 = markers-ab 的 d1 读数**（23.9–38.4% → 修正后 0–6.2%）。
  - **③ 方向无关宽松式**：零效果 = `hpΔ==0 ∧ bdΔ==0 ∧ enΔ≤0`（对伤害安全，但把"场面缩小/治疗对手"也算有效果）。**污染面 = variance §3.1 / ab §3 的 d7「44–98%」旧读数**（修正后合并 46.1–97.9%；「唯一 0% 的树 = d7 最稳赢家 econph t1，合并 0/395」仍成立）。
- **符号（踩过的坑）**：`oppHpDelta = totalHp(oppAfter) − totalHp(oppBefore)` ⇒ **对手掉血为负**。"有效果" = `(oppHpDelta < 0) or (boardDelta > 0)`（完整形态另含 `energyDelta > 0` 即己方充能净增；`energyDelta = 999` 是"出战角色换人、充能差不可比"的哨兵，**不计入**）。**旧版误用 `oppHpDelta > 0` 当"有效果"，把造成伤害判成零效果**（"爆发 13133 11/11 零效果"即由此而来）。修正后 d1 零收益率 **23.9–38.4% → 0–6.2%**；d7 的 13052 读数保持 ~97%（那本来就是零收益，不是 bug）。旧报告回溯已完成（P0-2，见上「三种历史判据」）。**源码**：`noop.py:27,29–31`（对账物）、`noop-cast.ts`（现行）。
- **join 口径**：trace 的 action 条目（`method === "action"` 且有 `sigHash`）按 `planStateSignature` → `sigHashOf` 反查 state log 的 `exposeState(side)` 视图索引，同哈希多次出现按**出现顺序队列 shift** 配对；`before = views[i]`、`after = views[i+1]`。**视角逐局取该局 trace 头部的 `side`**（`--side` 只选 trace 文件、**不覆盖视角**；镜像配对批里 `mirroredGames` 常达一半，实测 8/16——固定 `side=0` 会把这半样本按对手视角记账；历史 bug 在 `ab/tools/ndne.ts:13`，非 ndne2.ts）。trace 缺 `side` 才回落 `--side`（`perspective:"fallback"` + 告警）。`totalHp` = 该侧全部角色 `max(0, health)` 之和（防御性截断）；`boardDelta` = 该侧"角色 attach 实体 + 召唤物 + 支援区 + 战斗状态"计数差。**源码**：`ndne2.ts:14–15`（`totalHp`/`boardCount`）、`:37`（每局 `side`）、`:47,56–58`（`sigHashOf` 建索引 → `q.shift()` → `before`/`after`）、`:77,79`（两个 delta）。
- **窗口**：单步（`after = views[i+1]`）与三步（`ndne3.ts`，`after3 = views[min(i+3, len−1)]`，为"伤害/召唤在后续 process step 结算"而设）**实测无差**——可复现口径 = `plan:noop-stats --window 1|3` 对 markers A/B 26 个 `*-a` 批的复测：池化 **65.9% vs 64.8%**、d1 **2.9% vs 2.4%**、d7 **80.8% vs 79.6%**（逐批差 ≤1.2pp；旧断言 38.4% vs 37.5% 为其聚合子集）——窗口一致 ⇒ 旧读数**不是**结算延迟造成的，勿再以"结算延迟"解释零效果读数。**源码**：`ndne3.ts:66–68`（对账物）、`noop-cast-io.ts` 的 `window: 1|3`（现行）。
- **tempo/info 类单列（L1-7，2026-10-09）**：来源 = 清单 `output/attribution-testdata/_audit-infra/L1-CHECKLISTS.md` L1-7（"以信息增益为目标的行动"）。`casts` / `zeroEffect` / `zeroEffectShare` / `perSkill` / `perRule` / `perGame`（旧键）**行为逐字节不变**（仍只收 useSkill）；新增增量键 `tempoInfoActions` / `tempoInfoCovered` / `tempoInfoShare` / `perTempoInfo`（逐 `actionCase`：`actions` / `tempoInfo` / `tempoInfoShare` / `productive`），单列 `elementalTuning`（调和）与 `switchActive`（换人）中**三项皆否**的动作——它们不是"什么都没做"，而是"只改了节奏或信息"，**不并入零收益率的分子/分母**。判据**同源**（`classifyNoopCastAction` 复用 `isZeroEffectCast`，只换标签）、不引入新阈值、**不估信息价值**（那属清单 L1-2 的 belief 模型；本项只做"不误伤"）。汇总行尾部追加 `tempoInfo=<分子>/<分母>`（前缀逐字节不变）；report.md 末节 `## tempo/info 类（L1-7…）`。**源码**：`noop-cast.ts` 的 `NOOP_CAST_TEMPO_INFO_ACTION_CASES` / `isTempoInfoActionCase` / `classifyNoopCastAction` / `aggregateNoopCasts`；读取层（`noop-cast-io.ts`）**不做 actionCase 预筛**，非 useSkill 行带差分流出。

### 10.17 选择判据（best-of-K 选择器，`plan:select`，2026-09-17）

`plan:select`（`cli/run-plan-select.ts`，纯函数 `plan-select.ts` 的 `selectPlanCandidate`）：候选 plan + 固定参考 + 每方向局数 + seedBase → 每候选**双向**小批（同一 seedBase、`alternateFirstPlayer`）→ 配对 `winRate = (W + 0.5·D)/slots`（与 `variance/tools/analyze.py` 逐字同源）+ `noop-cast` 零收益率（§10.16）→ top-1。**只写 `--out`**；产物 `select-report.json` + `report.md` + `plan.selected.json` + `runs/**`。

- **选择规则**：主键 `noopShare` 升序 + **5pp 容忍带**（≈ n≈200、p=0.5 时两读数之差的 1σ）→ 带内次键 `winRate` 降序（平局 0.5 记分）→ id 字典序兜底（同输入恒同输出）。不选"阈值过滤 + winRate"的原因：d7 整臂可全是刷子树，硬阈值会清空整臂退回胜率（且 d7 胜率被平局污染）。
- **缺失铁律**：`noopShare = null` 或 `casts < minCasts`（默认 20）⇒ 未测，**不得当 0%**、排在可测候选之后；全不可测才退化按 winRate（显式告警）。`primaryDiscriminates` 标记主键是否有动态范围（区分"判据的功劳"与"胜率的功劳"）。
- **协议 v2 反向批配对坑**：配对记分必须读反向批目录的 **`summary.json`**（参考执舵的主计划统计，其 losses = 候选 wins）——读 `summary.side1.json` 会把候选的 losses 重复计入（读数差 2 个胜场量级）。
- **回测验收**（variance 语料块外验证：`output/decision-discipline-variance-20260917/SELECTOR-BACKTEST.md`）：**部分达标**——3/6 臂双向 ≥ +20pp（d1 off / d1 econph / d7 econph），池化 a→b +29.4pp / b→a +16.8pp / 双向均 +23.1pp（理论 ≈ +28pp）；跨 seedBase 选择一致 5/6。边界：d1 上 noopShare 无动态范围（主键退化 ⇒ 增益实出 winRate 次键，d1 需 ≥32 局/方向或 K≥5）；d7 高平局臂（>70%）的 ΔWR 臂均值不可读，评估口径应换 0.5 记分 winRate + 平局率。

### 10.18 协议 v3 口径（round-robin + Bradley-Terry + stall 单列，`plan:arena`，2026-09-17）

> 本节 = §10「已知计数偏差」的第 18 条（与 1–15 同源；独立成节以便 §5.x 与进度文档按 `§10.18` 直接引用）。事实来源：`src/runtime/plan-oneshot/protocol-v3.ts`、`cli/run-plan-arena.ts`、`output/protocol-v3-calibration-20260918/REPORT.md`（逐条读代码与数据核对，非转述）。

**工具**：纯函数 `src/runtime/plan-oneshot/protocol-v3.ts`（55 单测）+ CLI `cli/run-plan-arena.ts`（14 单测）：

```
pnpm run plan:arena -- \
  --candidate <label>=<plan.json> [--candidate ...] \
  [--reference <label>=<plan.json> ...] [--arm <label>=<armId> ...] \
  --games <每对每方向局数> --seed-base <int> --out <dir> \
  [--opponent-deck-code <code>] [--concurrency <n>] [--game-version <v>] \
  [--trace-signatures full|lean] [--max-rounds <n>] [--stall-draw <pp>] [--stall-round <ratio>] \
  [--allow-unverified-reference-arm] [--force] [--allow-opponent-mismatch]
```

产物 `<out>/arena-report.json` + `<out>/report.md` + **每条批跑的 config** `<out>/configs/<pair>.<dir>.json` + 逐批 run 目录 `<out>/runs/**`。**只写 `--out`**。与 `plan:select`（§10.17）的分工：`select` 是**选择器**（候选 + 单一固定参考 → top-1，契约冻结）；`arena` 是**测量器**（池内全配对 + 可选外部参考 → 全池评级 + SE + 分辨力），不做选择。

**协议 v3 相对 v2 的三处修法**（进度文档 §6.2/§6.3/§6.4）：

1. **参考树不得属于被测臂**。`plan:arena` 默认**池内全配对（round-robin）**，参考是可选项；`guardArenaNodes` 机械拦截三种情形：①参考未声明归属臂（`--arm <ref>=<armId>` 必填；`--allow-unverified-reference-arm` 只放行这一种且降级 warning）②参考与任一候选**同源臂**③参考与任一候选**同一 planId**（同一棵树）。**残留局限**：臂归属来自命令行声明，无法从树本身推断——`planId` 查重只能抓"同一棵树"，抓不到"同臂的另一棵树"。
2. **平局做一等读数**：每配对出 `aWins/bWins/draws/slots/decisive/aWinRate(0.5 记分)/aWinRateDecisive(只算决胜局)/deltaWR/drawRate` + **stall 表型**。`ΔWR = (W−L)/(W+L)`，**平局不进分母**；`decisive = 0 ⇒ ΔWR = null`（不是 0%）。
3. **K 棵树的配对矩阵 + Bradley-Terry**：全对对比 + 评级 + Fisher 信息 SE，不再只与单棵树比。

**配对记分**：与协议 v2 / `variance/tools/analyze.py` **逐字同源**——A 的配对胜 = dir1（A 执舵批）的 `wins` + dir2（B 执舵批）的 `losses`；**必须读反向批的 `summary.json`**（其 losses = A 的 wins），不是 `summary.side1.json`（后者把 A 的 losses 重复计入；§6.8）。反向批的 `summary.side1.json` 只用于**身份核对**（两方向的候选 planId 必须一致、平局数必须自洽），不一致进告警。

**Bradley-Terry 口径（选定并文档化）**：

- **主口径 = 平局 0.5 记分的普通 BT**（`tieMode: "half"`）：平局当半胜 ⇒ 有效胜场 `W_i = wins_i + 0.5·draws_i`，权重 `n_ij = games_ij`。拟合 = **MM 迭代**（固定点 `π_i ← W_i / Σ_j n_ij/(π_i+π_j)`，与加权似然 `ℓ = Σ W_ij θ_i − Σ n_ij·log(e^{θ_i}+e^{θ_j})` 的驻点等价——`∂ℓ/∂θ_i = 0` 逐项代入即得）。**未选 Davidson 扩展**：其平局参数 ν 在"全平局配对"（d7 stall 黑洞）上不可识别，会把"零信息"伪装成"估出了 ν"；0.5 记分与协议 v2 的 `winRate` 同口径，新旧读数可直接对照。
- **标准误 = Fisher 信息近似**（非 bootstrap）：`J_ij = n_ij·p_ij·q_ij`（`p = π_i/(π_i+π_j)`），**锚定一个节点**（默认 id 字典序最小；`anchorId` 可指定）后取约化子阵求逆；`Var(θ_i − θ_anchor) = (J_red⁻¹)_ii`，`Var(θ_i−θ_j) = V_ii+V_jj−2V_ij`。**单点评级 SE 一律是"相对锚点"的 SE**（BT 的 θ 只在相差意义下可识别，1 方向是零空间）。**只对锚点连通分量给 SE**；断裂分量 SE = **null**（不编造 0）。
- **缺失数据纪律（沿用 §10.17）**：某方向缺 `summary` ⇒ **不得当 0 胜**；两方向全缺 ⇒ 该配对整条不进 BT（`missing` + 告警）；只有一个方向 ⇒ 只用现存方向（`complete: false` + 告警）。**零局数节点不给评级**（`unrateableIds`，≠ "评级 0"）。
- **敏感性口径**：`bt.decisive`（平局丢弃；全平局配对整条丢弃 ⇒ 可能不连通）；有 stall 配对时另跑 `bt.stallExcluded`（stall 配对按 0 信息处理并单列理由）。
- **确定性**：MM 每步把 θ 平移到均值 0、收敛判据 `max|Δθ| < 1e-10`（默认上界 500 步）；同输入两次拟合逐位相同。

**stall 表型判据**（只用 `summary.json` 可读到的字段）：

- `draw-dominated`：`drawRate = draws/slots ≥ --stall-draw`（默认 0.5）；
- `round-cap`：`max(两方向 avgRounds)/--max-rounds ≥ --stall-round`（默认 0.9）**且** `draws > 0`；
- 匹配到任一项 ⇒ `stall = true`，`reasons` 单列，随配对表与逐节点读数（`stallPairings`/`stallShare`/`allDrawPairings`）一起出。`avgRounds` 达到上限但**无平局**不算 stall（那是打满后分胜负）。引擎回合上限默认 15（`core/src/base/state.ts` 的 `maxRoundsCount`）。

**分辨力口径（本次踩过坑，写死）**：

- `ΔWR` 是**百分点**的 `(W−L)/(W+L)`（范围 ±100pp）= `100·(2σ(θ) − 1)`；**等价地「0.5 记分胜率优势 pp」= ΔWR/2**。引用 pp 必须写明是哪一种（见下）。机读字段名已固定：`pairs[].deltaWR`（= `(W−L)/(W+L)`）与 `contrasts[].deltaWRpp`（= `(2σ(Δθ) − 1)·100`）都是**全尺度**；`contrasts[].deltaWinRateAdvantagePp` 才是半尺度（= `deltaWRpp/2`）。
- `se(θi−θj) = √(1/(K·g·w))`：`K` = 池大小、`g` = 每对**每方向**局数、`w = p(1−p)` 取目标效应点。固定总预算 `N` 时 `se ∝ √((K−1)/N)` ⇒ **K 越大越贵**（每条边都要摊局数）。
- **δ 法换算的百分点系数是 50，不是 25**：`ΔWR = 2σ(θ) − 1` ⇒ `dΔWR/dθ = 2σ'(0) = 0.5` ⇒ `sd(ΔWR)pp = 50·se(θ)`（`resolvabilityOf` 的 `sdWRpp`）。该线性化**只近 50% 处可信**（`|θ| ≳ 0.5` 时高估宽度，因为 σ 压缩两端）。
- **对比读数尺度勘误（F10，2026-09-19；首次实战读数 `output/sayu-fix-verify-20260919/arena` 抓到）**：`fitBradleyTerry` 的 `contrasts[].deltaWRpp` 旧含义是 `(σ(Δθ) − 0.5)·100`（**半尺度** = 「0.5 记分优势」），而同一对比 `ci95` 的半宽取自 `resolvabilityOf().halfWidth95Pp = 1.96·50·se`（**全尺度** ΔWR）——点估计半尺度、半宽全尺度，2× 混用 ⇒ `ci95` 不可直接读（实测 deepseek 那对被读成 `[-13.9, +7.1]pp`，同尺度实为 `[-3.7, +17.3]pp`）。**现口径（2026-09-19 起）**：① `deltaWRpp` 统一为文档 ΔWR **全尺度** `(2σ(Δθ) − 1)·100`（与 `mde80Pp`、`pairs[].deltaWR` 同尺度）；② 旧值由新字段 `deltaWinRateAdvantagePp`（= `deltaWRpp/2`）精确保留；③ `ci95` 端点改用 **logistic 反变换** `(2σ(Δθ ∓ 1.96·se) − 1)·100`（新增 `ci95Method: "logistic"` 标签）——δ 法线性区间另落 `ci95DeltaMethodPp = deltaWRpp ± halfWidth95Pp`，**只作对账**（`|Δθ| ≳ 0.5` 时偏宽；`resolvability.halfWidth95Pp` 仍是 δ 法、仅供该字段与 `achieved` 用）；④ 两处对比表（`renderBtContrastTable` / `renderBtContrastTableOf`）表头加 †（文档尺度、logistic）与 ‡（δ 法参考）脚注。**旧产物怎么读**：2026-09-19 之前写入文件的 `arena-report.json` 整体 ×2 才到文档 ΔWR 尺度（`ΔWR = 2·deltaWRpp_旧`、同尺度区间 `= 2·ci95_旧`）；更稳的做法是取其中的 `deltaLogit` / `seLogit` 交给导出的纯函数 `contrastReadingOf(deltaLogit, seLogit)` **只读重算**（不重跑对局）。尺度无关的独立对账口径仍是 Wilson（`wilsonIntervalOf`，本次校准即用该口径与 Fisher SE 并排对账）。
- **MDE / 功效必须建在 logit 尺度再经 σ 映射**：`MDE80(θ) = 2.8016·se`、`MDE80(ΔWR pp) = (2σ(MDE80(θ)) − 1)·100`、`功效(target) = Φ(θ_target/se − 1.96)`；`θ_target = logit(0.5 + targetPp/200)`。把 MDE 判据建在**线性化的 ΔWR** 上会把"分辨 15pp 需要多少局"从 **176 局/方向**放大到 **~1400 局/方向**（8 倍）；本次校准由 Wilson 区间与 Fisher SE 并排对账抓到（两者本应吻合到 ~1.5%，当时差 2 倍），勘误已固化进常量、单测与本节。
- **设计表（K 池、ΔWR 口径）**：15pp@MDE80 = 87/176/44/22 局每方向（K=2/3/4/8；总局数 174/352、708、1056、2464）；20pp@MDE80 = 49/100/25/13 局每方向。`roundRobinDesignTable()` 可现算。
- **镜像 null 是恒等式，不是抽样**：同 `seedBase` + `alternateFirstPlayer` 下 dir1 第 k 局与 dir2 第 k 局是同一局换位；两棵树逐字节相同时 A 每 seed 恰得 1 分/2 槽 ⇒ **ΔWR 恒 0、BT Δθ 恒 0**（实测 n=104 精确 52-52-0）。所以镜像 null 只证明**零偏置**，**不能**估噪声；噪声尺度要么取自**跨 seedBase 的非镜像复本**（同配对两块 ΔWR 之差的 rms vs 二项预测 √(sd₁²+sd₂²)），要么取自设计式。
- **校准结论**（`output/protocol-v3-calibration-20260918/REPORT.md`，8 arena / 600 局，全程无 LLM、确定性，独立 Python 对账逐格一致）：已知对 d7 `econph.t1 × econph.t2` 池化 **n=364**（K=2）⇒ `se(θ) = 0.1048`、**MDE80 = 14.6pp ΔWR**、功效@15pp = **82%**、@20pp = 97%，观测点 Wilson 95% 半宽 3.9pp ⇒ **15–20pp 可分辨：达标**；`se` 公式由跨 block 离散实证（block-2 观测 rms 10.7pp vs 预测 8.7pp；block-1 观测 35.4 vs 预测 41.7pp，mean z² 0.80，df 6）。

### 10.19 配对胜率闸（`plan:gate`，2026-09-18，P2-1③ 代码闸第一步）

> 用途：reflect 修订的**强度闸**——"修订不显著强于修订前版本则不采纳"的独立测量器（裁定形态 = 两步走的第一步：先独立 CLI，由编排脚本在 reflect 后调用）。纯函数层 `src/runtime/plan-oneshot/plan-gate.ts`（43 单测）+ CLI `cli/run-plan-gate.ts`（15 单测含真实引擎 e2e）。**第二步（reflect 内置 `--strength-gate off|on`，默认 off）已于 2026-10-09 落地**，口径见本节末「reflect 内接（第二步落地）」。

**对局一致性（机械执行，用户硬性要求）**：验证对局 = 该决策网**证据链对应的同一批对局**——`--run-dir` 给证据 run 目录时，side 由 `plan.side<N>.planId`（回退 `summary[.side1].planId`）与 `--base` planId 比对推导；对手 = 归档 `plan.side<1-side>.json` 的 `context.deckCode`；gameVersion = `summary.gameVersion` 经 `resolveBatchGameVersion`（与 plan:batch V0 解析序逐字同源）。显式 `--side/--opponent-deck/--game-version` 与 run-dir 冲突时**一律 run-dir 优先 + warning**。fail-fast（一个字节不写、exit 1）：读不出对手/side、版本错配（`--force` 降级 warning）、base/revised `deckCode` 不同（跨牌表非本闸对象）、逐种子 `planSide` 不一致（不是同一批对局）。**镜像自比批**（证据目录两侧同 planId，镜像臂主力形态）判为合法证据链：对手 = 该树自身、side 记 0 + warning。**no-op 守卫**：声明 planId 或内容寻址 `computePlanId` 相同 ⇒ 不跑局、按 reject 类出报告（零修订不是强度证据）。

**配对估计器（主口径）**：逐种子差分 `Δ_i = revised 得分 − base 得分`（胜 1 / 平 0.5 / 负 0，**平局不丢样本**）的 **bootstrap 百分位 CI**（replicates=10000、确定性固定种子 mulberry32=20260918、线性插值分位数）。选型理由：① 三区判据要区间 + 可平移 `--min-effect`，符号检验只有 p 值；② Δ 的 5 点格 {−1,−0.5,0,+0.5,+1} 上正态/配对 t 不可信，bootstrap 无分布假设；③ 确定性复跑。次口径（不进裁决）= 精确符号检验（revisedBetter/baseBetter/ties + 双侧精确 p），与主口径反向 ⇒ 提示样本不足。非配对参考读数直接复用 protocol-v3 的 `pairingReadingOf` + `classifyStall`（逐批 + 合并），敏感性口径 `decisiveOnly` 与 drawPairs/roundCapPairs 单列。

**三区裁决与退出码**：`adopt` ⟺ CI 下界 > `--min-effect`（默认 0 = "不升则拒"；分数单位，0.03 = 3pp 主口径 ≈ 6pp ΔWR）；`reject` ⟺ CI 上界 ≤ 0；否则 `inconclusive`。退出码按 verdict 恒常映射 adopt=0 / reject=1 / inconclusive=2；**采纳决策读机读开关 `adoptionBlocked`**（实用档，2026-09-18 用户裁定）：`reject` / `no-op` / 守卫触发的 inconclusive（`no-pairs` / `insufficient-pairs` / `zero-difference`——无测量、测量失败、或经 n 对证明零差异，采纳即纯 churn）⇒ `true` 阻止；**普通 inconclusive（区间跨阈）⇒ `false` 放行但留痕**（`adoptionNote: "inconclusive-adopted-without-strength-evidence"`，接入方须把 verdict 记入产物）。理由：实测修订链效应量级 ~3–12pp ΔWR，恰在可负担局数分辨线下方（n=176 实测三对全 inconclusive 且 CI 紧跨 0），全冻结会卡死进化——闸拦的是显著退化与零信息产物，不是"测不出"。

**口径陷阱（与 §10.18 分开写）**：① 主口径 pp = 0.5 记分制胜率差（Δ=1 ⇒ 100pp），报告同给 `equivDeltaWrPp = 2×`；② `--games` = **每批局数 = 配对数 n**（两批各 games 局、alternateFirstPlayer 批内覆盖两先手方向），不是 §10.18 的"每方向"；分辨 15–20pp ΔWR 需 n≥176 量级；③ `mde80Pp` = 观测 sd 的设计读数（2.8016·sd/√n），**不套 §10.18 的 50·se(θ) 系数**。产物：`<out>/gate-report.json` + `report.md` + `configs/{base,revised}.json`（plan:batch 可复跑）+ `runs/{base,revised}/**`；只写 `--out`。

**实测自证**（真实引擎无 LLM）：真实臂 d1 r0→r1（n=16）Δ=+12.5pp（0.5 记分）/ +25pp ΔWR、CI=[−12.5,+37.5]pp ⇒ **inconclusive**（16 局分辨不了，与 MDE 口径一致）；同数据 `--alpha 0.7` ⇒ adopt；退化 fixture（coverage 38.9%→77.8% 但逐种子 Δ 恒 0）⇒ zero-difference 守卫 ⇒ inconclusive——P2-1③「coverage 改善 ≠ 强度改善」的机械演示。

**reflect 内接（第二步落地，2026-10-09；L1-4 解决方案 1）**：旗标 `plan:reflect --strength-gate off|on`（**默认 off** ⇒ 零行为差：不构造请求、不调执行器、finalGate 报告与产物逐字节不变）。on 时在 finalGate **单树分支**的 `planId` 检查之后追加一次配对强度闸：

- **逐组跑闸 + 汇总**（`cli/strength-gate.ts`，判据复用不重写）：reflect 的每个 `--run-dir` 证据目录 = 一个组（anchor 模式的"本臂 vs 本臂 / 本臂 vs 对臂"两个批目录天然逐组），每组的 `base` = 该组归档树 `plan.side<N>.json`、`revised` = 本轮修订树、`--side` = reflect 的 `--side`、`--games` = **20**（`alternateFirstPlayer` ⇒ n=20 配对，= `cli/ablate-criteria.ts` 的 N≥20 噪声纪律）、`--min-effect` = 0（"不升则拒"）、`--seed-base` = 该组 summary 的 `seedBase`（默认回落 20260918）；闸产物落 reflect 的产物命名空间（单树 `<out>.strength-gate/<label>/`，内含 `base.json` / `candidate.json` / `gate/`），证据目录只读。
- **三区映射**：`plan:gate` 的 `adopt → supported`、`reject` / `no-op → rejected`、`inconclusive`（含 `no-pairs` / `insufficient-pairs` / `zero-difference` 守卫）`→ inconclusive`；**N≥20 硬闸只加在 supported 侧**（`n<20` 的 adopt 降级 inconclusive），`rejected` 不套 N≥20——闸的价值在拦退化，把"样本不足"也用来放行退化等于拆掉闸（相对 `ablate-criteria` 的有意不对称，那里是双向下结论）。
- **汇总**：`rejected` 支配（任一组否决 ⇒ 整轮否决）＞ 全组 supported ⇒ supported ＞ 其余（含 0 组）⇒ inconclusive；不做"多数票"（跨组无共同尺度）。
- **裁决**：`rejected` ⇒ finalGate 拒（与既有 finalGate 共用 `gatedFinals` 打回预算，第 3 次 final 仍是既有行为的强制放行；该次裁决全文在 `<out>.transcript.jsonl` 的 finalGate feedback 里可审计）；`supported` ⇒ 放行（不落键）；`inconclusive` ⇒ **放行 + 留痕**：产物 `plan.sampling.adoptionNote`（增量可选键，值 = `inconclusive-adopted-without-strength-evidence (strength-gate: <label>:<verdict>(n=…))`，由写入文件前的检查 `cli/plan-landing.ts` 的 `markAdoptionNotePlan` 写入；`sampling` 不进 `computePlanId` ⇒ **planId 不变**，旧产物无此键 ⇒ 读侧按 n/a）——与本节「实用档放行但留痕」同纪律。
- **失败时的行为（有意）**：执行器抛错（证据链缺归档计划 / 版本错配 / 磁盘错误）⇒ 该组 `inconclusive` + `gateVerdict="error"`，**不阻断**进化链（默认 off ⇒ 只有显式开的实验臂会走到这里；把工具链故障折成 reject 会让整条 reflect 链在基建问题上冻结），但**强制留痕**（写进 `adoptionNote`）。
- **接入边界**：闸只接 `--patch` harness 的 finalGate（one-shot 无 finalGate ⇒ `--strength-gate on` 启动即拦，不做静默 no-op）；**portfolio 层化闸仍未做**（on + portfolio 打一行告警）；patch 兜底写入（`turn_cap_draft`）不走 finalGate ⇒ 不落 `adoptionNote`。单测（`cli/strength-gate.test.ts` 14 例 + 写入文件前的检查 5 例 + 源码接入守卫）全部**注入 mock verdict**，不真跑对局；真实执行器只在注入假 `runGate` 的管线测试里被调用。

**已知边界（第二步落地后仍存）**：~~portfolio 层化闸未做~~ ⇒ **2026-10-10 已接**（测量对象 = 组×层：general + 本组路由匹配的 single 层，single 层 base 取 manifest 树（batch-runner 不归档 single 树，等价性由 portfolioId 断言保证）；**零修订层不测**（判据 = 声明 planId ∨ 内容寻址 id 相等，与 plan:gate 的 noOp 同源——单比声明值会在 H12 前旧产物上假否决整轮修订，真机实证）；汇总裁决同单树口径；inconclusive ⇒ 逐层 `sampling.adoptionNote` 留痕）；`rejected` 最多打回两次（第 3 次 final 强制放行是既有 finalGate 行为，非本闸口径）；交叉对手证据包的逐组汇总已实现，但"跨组加权"（不同组局数不同时按 n 加权）留作扩展点。**残余**：单树分支的零修订判据沿用既有单等式（逐字节不变约束），H12 前的陈旧产物在单树臂仍可能被 no-op 假否决一次（另批收口）。**2026-10-10 补强（真机发现的基建缺陷修复）**：baseline 对手（证据目录无 plan.side1.json）时闸请求曾不带对手牌表 ⇒ deriveGateEvidence fail-fast ⇒ 闸一局未跑却落 inconclusive 留痕；现 `readGateOpponentDeck` 逐级解析（归档对手计划 ⇒ 照旧不显式传 / `summary.opponentDeckCode` 将来通道 / 逐局 `plan_trace.json.deckCodes` + 自洽闸（自己那格必须等于归档树 deckCode，不等宁可 fail-fast）），且 `gateVerdict="error"` 的留痕带 `:error` 后缀——"测了但不确定"（`(n=…)`）与"根本没测成"（`:error`）机械可分辨。验证产物 `output/l1-integration-battles-20261010/gate-fix-verify/`。

### 10.20 威胁读数的减费覆盖边界 = 残余下偏估计（2026-09-19，e1；同日 P4-e2 实装可见源下界修正；同日 P1-6 增补可见增伤源上界修正）

> 本节 = §10「已知计数偏差」的第 20 条（与 1–15 同源；独立成节以便 §3.4 与进度文档按 `§10.20` 直接引用）。事实来源：`threat.ts` 文件头注与 `visibleDeductAdjust` 头注、`docs/records/archived/feature/2026-09-19-cost-modification-transmission-plan.md` §2.2(e)（逐条读代码核对，非转述）。

**口径**：`opp.threat.*` 的成本基准是 **GameData 静态卡面费**，再加 e2 的**可见源下界修正**（见下）。三类来源**仍不计入**：① 对手**手牌附着** 202（费用降低）/ 206（赋能改任意骰）——`hide=true` 时对手 `handCard[].attachment` 整体为 `[]`，机械上读不到；② 对手可见的**支援 / 装备 / 状态**类 deduct 中**不满足恒常判据**的部分（次数池 `.usage(N)`；可见变量池＝材料 / 进度 / 层数（`variableName`）；**每回合限次正证据** `hasUsagePerRound === true`；卡面表 `costModsOf` 查不到或未实现该可选方法）；③ **行动级 deduct**（`modifyAction*` 类，逐动作瞬时求值，静态侧不可知）。

**方向（与 §3.4 的"上界"相反，必须并读）**：`burstReady` / `burstP` / `lethal` / `lethalP`，以及 `maxDamage` / `maxDamageAfterSwitch` 的 `totalDice` 可达性过滤，在对手存在生效减费时是**下偏估计**——真实可达性只会更高。因此：读 `false` / `0` **不得**当作"对手一定做不到"的硬否证；只有 `true` / 正值可直接采信。被费用门槛挡掉、判为"本回合打不出"的技能，在对手有减费时仍可能打出。e2 修正只往这个方向抬（每源把技能总费门槛 −1，不设上限；**元素费要求与切人 1 骰不动**，概率类字段只因此改变"可付 / 不可付"判定），故**残余下偏依旧远大于修正**。

**已实装（e2，2026-09-19 P4，行为变化）**：`resolveThreatField` 经 `visibleDeductAdjust(opponent, cardFace)` 统计对手**可见**板面实体（`support` / `combatStatus` / 未阵亡角色 `character[].entity`，含装备与角色状态；**召唤物不在来源面**，按方案 §2.2(e)）里满足「c1 证据 `costModsOf(id)?.deducts === true` ∧ 非次数池 ∧ 无可见变量池 ∧ `hasUsagePerRound !== true`」的源，每源对技能 `totalDice` 门槛 −1（`diceBudget = diceTotal + adjust`）；`resolveThreatField` 新增**可选**第 6 参 `cardFace`（默认懒建 `buildCardFaceTable()`，仅当对手有可见板面实体时才建；data 源码不可得 ⇒ 空表 ⇒ 修正恒 0）。**未落任何产物键**（trace 的 `threat` 快照在 `plan-player-io.ts` 中设置，不在本批允许修改面内；`visibleDeductAdjust` 已导出，供后续给快照加增量可选键 `costModAdjust` 时复用）。

**已知外溢（方向相反，≤1/源）**：core `io.ts:492` 的 `hasUsagePerRound` 只暴露一个布尔——「无每回合计数器」与「本回合计数已耗尽」同报 `false`。因此本口径把**已耗尽的每回合限次源**也当作恒常计入（该源此刻实际已不能减费）⇒ 该类情形读数可能**略高**；同理，−1 不区分减免作用于哪种骰 / 哪类技能（源只减某元素而技能不吃该元素时亦略高）。消掉第一项需要 c1 证据补「定义是否含每回合限次」静态位（`card-face-table.ts` 不在本批修改面内），列为后续项。**第一条（残余下偏）仍是主项**：残留偏差对 threat 相关读数（fields 的 `opp.threat.*`、reflect 威胁锚点、`# Card-face checks` 之外的威胁行）一律有效。

**同日 P1-6 增补：可见增伤源上界修正（方向与减费项相反，必须并读）**。与 e2 共用**同一来源面**（对手可见板面实体：`support` / `combatStatus` / 未阵亡角色 `character[].entity`，**召唤物不在内**），但证据键 = `cardFace.get(id)?.bonusDamage`（该定义块内 `.increaseDamage(N)` 的**整数字面量**上界，条件分支取 max），每个匹配到的来源把伤害上界 **+N**（`threat.ts` 的 `visibleBonusDamage`，导出）。**判据与 e2 逐条反向**：e2 为「不得高估对手**资源**」而剔除次数池 `.usage(N)` / 可见变量池 / 每回合限次（`hasUsagePerRound === true`）；本项服务的是「不得低估对手**伤害**」的**上界**口径 ⇒ **三类条件性源一律计入**（宁可略高；对照：111111 寒烈的惩裁 `.usage(2)` + `.increaseDamage(1)` 在 e2 计入 0、在本项计入 1）。只剔除**阵亡角色**的附着（实体已随角色离场）；非字面量 `.increaseDamage(<表达式>)` 不落键 ⇒ undefined = 静态不可得、**不是** 0 的反证；同一 defId 多份实体各计一次（线性叠加、不设上限）；表缺失 / 未知 defId / 无增伤字面量 ⇒ 修正恒 0（旧行为逐字节一致）。

**随动 / 不动的字段（4 + 2）**：`maxDamage` / `maxDamageAfterSwitch` / `lethal` / `lethalP` **全部抬高**（`lethal` 只会更可能为 true，`lethalP` 经同一 maxSkillDamage 路径）；`burstReady` / `burstP` 是**支付类**字段，**不受影响**。**残余低估（必须记住的方向）**：对手**手牌**增伤牌（隐藏，如仙跳墙 / 元素共鸣 / 快速切换）、**我方**出战位上的「受到伤害 +N」（如 301206 失冕的宝冠——本批来源面只覆盖**对手**可见实体）、**行动级**增伤不可见 ⇒ 上界仍可能偏低。**已知粗粒度（方向仍为上界，不构成下偏）**：不区分该增伤源作用于哪种伤害类型 / 哪类技能 / 本次是否仍有可用次数（`.usage` 已耗尽时引擎只报 `usage` 变量、本批不读），也不区分"增伤只对后台 / 自己"，个别情形可能略高。**未落任何产物键**（`threat` 快照在 `plan-player-io.ts` 中设置，不在本批允许修改面内；`visibleBonusDamage` 已导出，供后续给快照加增量可选键时复用）。

**口径沿革**：e1（本次同批先行落地）只是文件头注 + prompt 说明（`plan-schema-spec.md` 的 `opp.threat` 条目）+ 本文档的**显式声明**，零计算路径与产物字段变化；e2 同日落地，**改变 threat 六字段的数值**（不新增/不改任何计数与产物字段，不改 trace schema）。

### 10.21 coverage / fallback 口径分界（selectCard 引擎代选点剔除，2026-09-18 P1-4）

> 本节 = §10「已知计数偏差」的第 21 条（与 1–15 同源；独立成节以便 §3.3 与 §4 按 `§10.21` 直接引用）。事实来源：`trace.ts` 的 `isEngineDelegatedPick` / `PlanTraceSummary` 头注、`batch-runner.ts` 的 `finalizeSummary` 头注、`evidence-extract.ts` 的 `isDigestVisibleEntry`（逐条读代码核对，非转述）。

**改了什么**：`selectCard` 的 `first_candidate` 兜底点（**引擎代选**：`plan-player-io.ts` 的 `chooseCard` 对所有 selectCard RPC 恒选第一候选）从 **coverage 分母**与 **fallback 分子**中剔除。理由 = 这类点没有计划规则参与的余地、按构造**必然** fallback，计入会把「计划规则未覆盖的场景」与「引擎代选」混为一谈（结构性压低 coverage、抬高 fallbackRate）。**例外**：selectCard 的其它 policy（如 `exception_default`，执行期异常）**不算**代选点，照旧计入 fallback。

**恒等式（同一批条目，机械可核）**：

- **旧口径 fallback = 新 `decisionCounts.fallback` + `decisionCounts.selectCard`**；
- **旧口径 coverage 值 = 新键 `coverageAllDecisions`**（仅代选点 > 0 时落键）；
- 批跑级（§4）：**旧 `fallbackRate` = (Σfallback + `selectCardDecisions`) / Σtotal**，而新 `fallbackRate` = Σfallback / (Σtotal − `selectCardDecisions`)。

**不可反推的键**：`perMethod` 是逐方法**原始**计数（selectCard 桶内 fallback 照数）⇒ **不得**用 `perMethod` 求和反推顶层 fallback；换算 = `Σ perMethod[*].fallback = decisionCounts.fallback + decisionCounts.selectCard`。

**旧产物逐字节同值**：旧 trace / summary 无 `selectCard` 键 ⇒ 消费侧按 0 ⇒ `fallback` = 旧 fallback、`coverage = ruleMatched / total`、`fallbackRate` 分母 = `total`——公式与数值都**逐字节等于旧版**。

**新旧 run 不可直接比（日期戳分界：2026-09-18）**：**跨 2026-09-18 的 coverage / fallbackRate 读数在"有引擎代选点出场"的对局上口径不同，不可直接相减比较**（差异是口径，不是行为变化）。跨代比较的办法：旧 run 取 `coverageAllDecisions`，或用上列恒等式折算成同一口径；`fallbackRate` 按 §4 的新分母重算后再比。**没有代选点的对局两侧同值**（多数普通对局即此类）⇒ 该断层只影响 selectCard RPC 真实出场的语料（选牌类机制）。

**判定纪律不变**：coverage / fallback 仍是**过程读数**（§8 的 P2-1③ 裁定），本批只是把"引擎代选"从读数里拿掉，**不构成任何"修订更强"的证据**。

**2026-09-20 追加（P2-9）**：`selectCard` 决策点里**由计划 `selectCard[]` 规则匹配到**的那些**不再是引擎代选** ⇒ 不计入 `decisionCounts.selectCard`、进 coverage 分母并计一次 `ruleMatched`（归因键 `opening:0`，见 §3.2/§3.3）。判据仍**单一来源** = `isEngineDelegatedPick`（`method === "selectCard" && fallbackPolicy === "first_candidate"`）：匹配到的条目无 `fallbackPolicy` ⇒ 自动落新口径，无需改判据本身。**旧语料 / 旧计划逐字节同值**（无 `selectCard[]` 键 ⇒ 全部点位仍是 `first_candidate` ⇒ `selectCard` 计数与三条恒等式完全不变）。**跨代比较**：只有"计划写了 selectCard 规则"的语料会偏移，偏移方向 = 分母纳入这些点、分子计一次匹配（真实行为变化，非口径变化）。

### 10.22 plan-replay 执行期归因与相位过滤（2026-09-19，F1/F2）

> 本节 = §10「已知计数偏差」的第 22 条（与 1–15 同源；独立成节以便 §8 与进度文档按 `§10.22` 直接引用）。事实来源 = `plan-replay.ts` 的 `attribution` / `entryRuleKeyOf` 头注与 `cli/replay-report.ts`（逐行读代码核对，非转述）。

**改了什么**：**F1** —— 逐 op 断言增**增量可选键** `attribution?: "trace" | "static" | "mixed"`，目标点集从"静态首条 when 匹配"改为**执行期归因优先**（口径见 §8 的「目标点集口径」条）。**F2** —— 匹配矩阵的 phase 维度改为与执行期逐点一致（每层只纳入该点匹配到的 phase 规则；该点未匹配到任何 phase ⇒ 该层仅 global 规则进链），修复前把**全部 phase 规则并集**进链。

**旧产物的解释边界（必读）**：
- **2026-09-19 之前产物的回放匹配矩阵含相位并集幻影读数**：其 phase 规则的 `hits` / `shadowed` 不可信（并集进链所致），**跨代不可比、作废处理**；要读这些读数须用新代码重跑静态回放。
- **无 `attribution` 键的 `replay-report` = 旧静态归因**（读侧按 `static` 处理），只能当**低置信过程读数**：该形态下的 `no-target` 只表示"静态首条匹配读不到"，**不表示**"该规则从未作答"。
- **解释边界 ①（engine-only 臂）**：engine-only 臂的 blunder 点只来自 eval ⇒ 该臂**本无目标点**，逐 op 断言恒 `no-target`——这是结构性结果，不是"规则真的从未作答"的证据（亦见 §7.1 `landedOpsWithoutFinal` 行）。
- **解释边界 ②（文本形态）**：`formatPatchVerification` 自 2026-09-19 起每行新增 `[attribution: …]` 后缀 ⇒ **文本形态与旧产物不同**（对账 transcript 时注意）；`formatPortfolioPatchVerification`（`cli/reflect-portfolio.ts`）**暂未加该后缀**——已知不一致，记录在案（portfolio 与单树核验文本目前不同形）。
- **既存限制（本批不修，plan-replay 已不依赖）**：`plan_eval.json` 的 `points[].matchedRule` 对 intent 局部规则仍是 `intent:?:global:<p>`（eval-game 的 `ruleKeyOf` 漏传 intentId）；F1 的执行期归因走 `entryRuleKeyOf`、不取自该字段，故不受影响。

**判定纪律不变**：回放匹配矩阵 diff 仍是**过程读数**（§8 的 P2-1③ 裁定），归因修复只让读数更贴近执行期，**不构成"修订更强"的证据**。

### 10.23 归档计划可能由合法转非法（validate F7/F8 存在性检查，2026-09-19）

> 本节 = §10「已知计数偏差」的第 23 条。事实来源 = validate F7/F8 交付报告；检查清单与两档判据见 §6 的 validate 行。

**改了什么**：validate 新增一批**存在性检查**（全部 `repairable=false` 的 **fatal issue**）⇒ **2026-09-19 起归档计划可能由合法转非法**：例如 `card_tag: "event"`（v4.8.0 无此 tag）一类形态现在会被 **fatal 拒载**（此前静默过闸）。

**实测面（897 棵归档抽样）**：新增 issue **2**（均为真缺陷）/ 新增 warning **72**（`prefer_reaction` 拼写错：`overload` 37 / `crystallize_geo` 20 / `freeze` 7 等）、**误报 0**。

**受影响的两棵树（重跑须 `--force` 或重生成）**：`output/decision-discipline-variance-20260917/battles/d1-off-t1-d7-a/plan.side0.json`、`output/tournament-48-flash/measure/r4/m1/6-vs-1/plan.side1.json`——用旧计划重跑批跑时会被 validate fatal 拒载（`--force` 降级 warning，或重生成计划）。

**已知未覆盖 gap（本批不报，勿读作"已校核"）**：mulligan / selectCard 的 `cardTag`、`phase` 闭包、`self.lastActionCase` 枚举、`.nightsoul`。

**判定纪律**：新增检查是**存在性**校核（两档判据 = `ctx.data` 默认整批跳过 / 牌 defId 槽位无 data 降级 warning，见 §6），fatal 拒载 = "写错了 defId / tag / var"；`prefer_reaction` 未知名只给 warning（软偏好静默失效，判死会误伤），**不得把 warning 当 fatal 读**。

### 10.24 fields-lint 口径断点（F3–F6 + 恒真闸 / 跨 scope 遮蔽 / latch，2026-09-19）

> 本节 = §10「已知计数偏差」的第 24 条。口径清单见 §6 的 lint 行；事实来源 = fields-lint F3–F6 交付报告。

**改了什么（摘要）**：① ①② 配对改**执行序**（priority 升序稳定排序，`path` 仍取原数组下标）；② 新增 **①b 恒真闸**（构造性恒真白名单、含 `anyOf` 即不报）；③ 新增 **①c 跨 scope 遮蔽**（global 早位 ⊆ phase 晚位，review 措辞）；④ 第 ④ 类扩展（`playCard` 的 `damage_min` 按卡面字面伤害校核 + `(self|opponent).active.hp` 阈值）；⑤ 第 ⑥ 类新增子类 **⑥f latch**（`probeFlagLatches`，与链探针同源）。**author 侧改带 ctx（cardFace + deck）**，自此产出第 ④ 类 findings 并计入 `--repair` 回注重试（§10.15③）。

**断点（跨 2026-09-19 不可直接比）**：上述变化 ⇒ harness 的 **`issueHistogram.lint` / `counters.lintFindings` / `cardFace` / `sequence` 跨断点不可直接比较**——计数面同时经历「author 侧从零到有的第 ④ 类」与「两个新子类（①b / ①c 与 ⑥f latch）」两类增量；`sequence` 另可能含 latch（§7.1）。比较序修复（①②）还会**改变既有 finding 的计数与方向**（修复前数组非升序的归档计划占 16.5%／另一口径 39.3%，见 §6），故连 `lint` 总量本身在跨断点语料上也只作趋势探针。

**旧产物读法（沿用既有 legacy 纪律）**：2026-09-19 之前的 `issueHistogram` / `counters` 是**旧计数集合**下的读数——按既有"缺字段按 0 + legacy/vintage 标注"纪律处理，**0 是缺数据、不读作"该代无此类问题"**；要读新口径须用新代码按同 config 重跑，或按各子类键（`cardFace` / `sequence` / 新子类）逐类对照后再比。

### 10.25 多伤害实例表示口径（markers / Σ 段 / 按实例增伤，2026-09-19 修复批）

> 本节 = §10「已知计数偏差」的第 25 条。事实来源 = `output/sayu-e-weapon-pipeline-audit-20260919/REPORT.md`（早柚元素战技"两段伤害 × 武器增伤"表示审计）的 P0-1/P0-2/P0-3/P1-4/P1-5/P2-6/P2-7 修复批；复跑探针 = 同目录 `probes/{probe-face,probe10-tighnari,probe5-threat,probe-deck}.ts`。

**改了什么（三类，全部在 gi-agent 侧；`@gi-tcg/core` / `@gi-tcg/data` / asset 接口零改动）**：

1. **卡面事实表（`card-face-table.ts`）**：① 伤害/治疗字面量扫描增补 `.do()` 闭包内的 `c.damage(DamageType.X, N)` / `c.endPhaseDamage(...)` / `c.heal(N)`（旧口径用反向断言排除闭包内调用 ⇒ 早柚 15072 的 1 点风伤被标成"数值不可静态确定"，全库 35+ 技能受影响）；② `dynamic` 的含义**收窄**为"存在**非字面量**伤害/治疗成分"（调用点数 > 已收录字面量数，或增伤/改伤调用的首参非字面量）——字面量写在闭包里**不再**算 dynamic，字面量增伤（狼的末路 311303 的 1/3 条件分支）也不算；③ 新增 `modifierOnly`（纯增益源：只有增伤/改伤、没有 damage/heal 调用）；④ 增伤落**字面量集合** `bonusDamages`（旧单值 `bonusDamage` 保留为集合最大值，含义不变）；⑤ 新增 `baseDamageSumOf`（Σ 字面量伤害段，**不含** `endPhaseDamage` 段）、`preparedSkillIdsOf`（技能 → 其生成的状态 → 状态 `.prepare(Handle)` 的目标技能）、`nameOf`（defId → JSDoc `@name`）。
2. **牌表渲染（`cli/deck-detail.ts`）**：技能行新增 `prepared:` 续行（后续技能名 / `#defId` / `base dmg …` / `no dice` / `resolves on this character's next action` / `no energy`）；卡牌行增伤改 `dmg +1 … +3 (per damage instance)`（旧 `dmg +3`）；`damage[]` 为空的纯增益卡/技能**不再输出** `base dmg dynamic · not statically known` 伪标记。
3. **数值口径**：fields-lint 第 ④ 类与锚点机检的 `damage_min`/`damage` 阈值改 **Σ段 + 2**（旧口径 `damage[0]` 单段；提纳里 17023 = 后台穿透 1 + 出战草伤 4，正确总伤被误报）；**dynamic 变体不再静默放行**——超出字面量下界 + 2 时落**信息级 finding**（fields-lint）/ `unchecked`（锚点，既有机制）。`threat` 的伤害上界改 **Σ段 + 实例数 × 可见增伤 + 主目标反应**（旧口径每技能只加一次增伤；prepared 后续是另一个 defId、**不并入**——报告 F7 的"跨行动不并"限定）。`mesh-skeleton` R4 斩杀线取**同技能 Σ段**（旧口径取单段最大字面量）。

**断点（跨 2026-09-19 不可直接比）**：

- **`game-rules.md` 进所有档系统提示词** ⇒ 14 条 prompt sha 参照值全部重钉（第九次，见 `cli/plan-prompts.test.ts` 头注）；prompt 字节变化本身不进任何 harness 计数，但**跨断点比 prompt 归因时须按新参照值复核**。
- **`issueHistogram.lint` / `counters.cardFace`**：`damage_min` 腿的 finding 集合变了两个方向——① 多段技能的正确总伤**不再**报（finding 减少）；② dynamic 变体（早柚 E 一类）在超出字面量下界时**新增**信息级 finding（旧口径该腿整体跳过 ⇒ 0 finding）。两向都在 `cardFace` 键内，**跨断点只能作趋势探针**。
- **`counters.lintFindings` / `repetition` 等其它子类不受影响**；锚点侧 `AnchorAssertionsSidecar.killMath[].status` 的 `ok`↔`unchecked` 归属会变（Σ 收录闭包内字面量后，早柚 E 一类从"整腿 unchecked"变为"低值 ok / 高值 unchecked"），`anchor-assertions.json` 的旧旁档与新旁档**不可按 status 逐条对照**。
- **`opp.threat.*` 数值**（maxDamage / maxDamageAfterSwitch / lethal / lethalP）**整体抬高的方向**：多段技能 + 可见增伤源时上界 = Σ段 + 实例数 × 增伤（合成例 `.damage(2)+.damage(1)` + 3 ⇒ 旧 6 / 新 9）；实数例（诺艾尔爆发：卡面单段 4 + 附加 1 的源码表伪影）按"卡面表优先"仍只计 1 个实例。旧 run 的 trace/eval 里 `opp.threat.*` 读数是旧口径，**跨断点比威胁类字段时须知方向**。
- **`<out>.mesh-skeleton.json`**（v2 起草形态旁档）：R4 的 `damage_min` 与 `rationale` 文案变了（Σ 段 + "lower-bound" 标注），旧旁档的该字段与新旁档**不可逐字节对照**；`damage_min` 只会**不降**（Σ ≥ 单段最大）。
- **锚点机检（2026-09-19 A 组 P5/P6/P7/P9/P3；与该日 Σ 批同源但独立于它）**：同为「判据变化 + 增量键」——
  ① `firstAttemptIssues` 类别集合扩了 6 个 issue 值（`invalid-number`/`invalid-type`/`reaction-unknown`/`reaction-bonus-mismatch`/`skill-def-id-mismatch`/`kills-hp-unreachable`）与 4 个 warning 值（`coverage-missing`/`source-mismatch`/`reaction-unreachable`/`reaction-bonus-unverified`，末项为同日**二轮生成实测**追加，见 ⑤）；旧聚合脚本遇未知类别应回落 `other`（**不得读作失败**）。 ② **自由文本 `reactionPrereq` 不再旁路超余量 `damage`**：实测抽样 7 个归档 anchor 的 35 条 prereq **全部**能解析成受控反应名，故该批产物在 v4.8.0 下 `killMath[].status` 逐条不变（已用新代码对全部 7 个 anchor 重算核对：`ALL SAME`）；但**未来**若模型只写「狼的末路 +3」这类纯装备自由文本，就会被报超标（正确写法 = `{extraConditions:[311353 一类 defId], bonusPerInstance}` 或带 `reaction` 的受控对象）。 ③ `damage` 为**数字串 / 负数 / 有伤害技能上的 0** 从「静默 ok」变成 `invalid-number` issue：卡面 `damage[]` 为空的技能（如宵宫元素战技 13052）写 0 仍放行。 ④ 旁档新旧按 `status` 仍可比（公式未动），按 `legs`/`basis`/`prereq` 只有新旁档有（旧旁档读取侧按默认/n-a）。

   ⑤ **（2026-09-19 二轮，基于生成实测；读数与命令见 `output/anchor-check-ab-20260919/REPORT.md`）**：用 A 组代码实跑 d0 × {deepseek-flash, glm-5.3-flash}（同卡组/镜像/v4.8.0/每模型同 seed/`--turns 4`，与 `output/sayu-fix-verify-20260919/plans` 的 **pre-A 参照版本**逐字段同参）暴露两处**生成摩擦**，均已修： **(a) `skillDefId` 抄卡面 `#` 前缀**（GLM 首轮 11/11 条写 `"#11043"`）：prompt 明写「digits only, JSON **number**」+ 回注文案点名「write 11043」。**判据不变**（仍是 `invalid-number`，**不做去 `#` 的兜底**，数字串纪律不破），实测二轮零复发。 **(b) `bonusPerInstance` 的「与静态推导值精确相等」是假阴性判据**：静态推导只用**技能卡面伤害元素**（`damageElementsOf(variants)`），而换元素效果——重华叠霜领域把**双手剑角色的物理伤害变成冰元素伤害**——能让「物理普攻 + 冻结 +1」真的成立。实测 GLM 两轮 15 → 5 条 issue、**整段锚点阶段失败**（其数字经算术复核**全部正确**：普攻 2 + 领域 1 + 冻结 1 = 4）；仅修 (a) 与回注文案后同 seed 复跑，残余 issue 仍**全部**落在该假阴性上（2 条，该中间态产物已被 after 全量复跑覆盖），阶段仍失败。新判据 = **可达区间**：`declared > 该反应可达上界`（冻结 +2 / 扩散 +1 一类永不成立）⇒ 仍 issue `reaction-bonus-mismatch`；`declared ∈ [0, 上界]` 但与推导值不同 ⇒ **warning `reaction-bonus-unverified`**（静态不可判：进 `warnings` 与 reflect 段，**不烧重试预算**）。`prereq` 读数增增量可选键 `bonusUpperBound`（旧旁档无 ⇒ reflect 侧不渲染任何新片段）。 **跨该点**：A 组落地到本轮之间的 anchor 若把「区间内但不等」记成 issue，现在变 warning ⇒ `firstAttemptIssues` 数量下降、锚点阶段通过率上升，**这是判据放宽而非模型变好**；`killMath[].status` 公式与 `AnchorAssertionsV1` 版本号仍不变。

   ⑥ **（2026-09-19 第二波 P2，与 P1/P8/P4 同批）**：**按 `skillType` 展开技能变体时排除 `prepared === true`**（`author-anchor-check.ts` 的变体解析与 `fields-lint.ts` 的 `skillVariantsOf` **同修**）。理由 = `prepared` 技能是准备状态在**本角色下次行动**自动结算的**另一个 defId**（早柚 15074 风风轮舞踢、深渊使徒 22035 涟锋旋刃），`threat.ts` / `card-face-table.ts` 早有「跨行动不并入」的口径，而两处消费点旧口径把它们并进源技能的「同类型全变体最宽松匹配」窗口。**后果**：① 余量窗口收窄（1507 元素战技的 4 由「≤ 15074 的 2+2」变为「> 15072 的 1+2」⇒ 转 issue）；② 变体集中不再有 dynamic 的 prepared 技能 ⇒ 该 `skillType` 的伤害腿不再被整体降级 unchecked（探针 B2 的 `damage=99 → ok` 消失，改由「牌组可解释上界」拦）。`skillDefId` 精确指名 prepared 技能本身**不受影响**（模型可以点名它，用 `preparedFollowUp` 声明跨行动）。**跨该断点**：`killMath[].status` 与 `issueHistogram.cardFace` 会有「ok/unchecked → issue」方向的翻转（**7 个归档 anchor 实测 `SAME=7 DIFF=0`**——它们的 damage 都落在源技能自身 Σ+2 内，未被该修正触及；见 `output/anchor-check-ab-20260919/REPORT.md`），按 F7/F8/F14 先例不得逐条对照。

**读法纪律**：这些改动**不是**新增计数键，而是同一批键的**判据变化**——旧产物若要按新口径读数，须用新代码按同 config 重跑；把新旧两代的 `cardFace` / `threat.*` / skeleton `damage_min` 直接相连，会把判据断点读成行为变化。**未做的口径取舍**（报告 P1-5 的验收期望与 Σ+2 机制的算术不一致处，明确记录）：`damage_min`/`damage` 的余量仍是**每个变体 +2 一次**（不是"每实例各 +2"），且**不含**牌组可见增伤上界 ⇒ 提纳里 17023 的 8/10、早柚普攻 15071 的 2+3(武器)=5 仍会报超标（后者在锚点侧按既有 `reactionPrereq` 逃生舱降级 unchecked）。要放行这两类需另立机制（每实例余量 + 牌组 `bonusDamages` 上界），本批不做。**2026-09-19 A 组 P3 已部分收口**：逃生舱从「任意非空字符串」收窄为「**受控** `reactionPrereq`」（反应名 + 加成 + 附着可达性可核对；纯装备前提写 `{extraConditions:[…], bonusPerInstance?}`）——即 15071 的 `2+3(武器)=5` 只要声明受控装备前提仍记 unchecked，而自由文本会转成 `damage-over-allowance` issue；**每实例余量与牌组 `bonusDamages` 上界仍属第二波（P1/P8）**。

### 10.26 锚点 ↔ 计划树数值联动读数（P10 第一阶段，2026-09-19）

> 本节 = §10「已知计数偏差」的第 26 条。事实来源 = `output/sayu-fix-verify-20260919/SCHEMA-PROPOSALS.md` §P10 第一阶段；实现 = `src/runtime/plan-oneshot/cli/anchor-plan-linkage.ts`（新建）+ `cli/run-plan-author.ts` 三处写入文件后接入。

**为什么要有这个读数**：锚点（`<out>.anchor.json`）与计划树是两份独立 JSON，唯一机械联系是「锚点整体贴进 author 的 user 消息」——因此「锚点说斩杀 9，树里那条 `kills: true` 是不是这个 9」此前**没有任何读数**。实测（`output/sayu-fix-verify-20260919/SUMMARY.md`）：两模型新旧树的 `then.damage_min` 规则数为 **0**、`kills` 各 **1** 条，而 killMath 有 6–9 条断言 ⇒ 锚点数值纪律对最终树**零传导**。本读数把这件事变成常规指标（**采纳率**），为 P10 第二阶段的一致性判据（warning 级）备好输入。

**产物**：`<out>.anchor-assertions.json` 的增量可选键 **`linkage`**（`AnchorLinkageV1`）。**旧旁档无此键 ⇒ 读取侧按「该产物产出时还没有本读数」处理（不是「采纳率 0」）**。写入时机 = **三条起草路径成功写入文件之后**（one-shot / `--candidates` / `--turns>1`；此时计划才存在）；失败路径不写入文件 ⇒ 无声跳过，锚点旁档保持原样。

**schema（`AnchorLinkageV1`）**

| 字段 | 含义 |
|---|---|
| `version` | 恒定 `"AnchorLinkageV1"` |
| `computedAt` | 计算时刻（ISO8601；纯落档元数据） |
| `planId` | 联动对象的 planId（旧产物/不可读 ⇒ null） |
| `entries[]` | 逐条 killMath 断言的读数（下标与旁档 `killMath[i].index` 同源） |
| `entries[].matchBy` | `"skill_def_id"`（精确）｜`"skill_type"`（兜底）｜`"none"`（树中无引用） |
| `entries[].ruleKeys[]` / `rules[]` | 匹配到的 canonical 规则键（`formatRuleKey`）与规则明细（`scope`/`priority`/`actionCase`/`skillDefId`/`skillType`/`damageMin`/`kills`/`whenSummary`/`reason`/`characterGuard`） |
| `entries[].referenced` | 树中是否有任何规则引用该技能（= `ruleCount > 0`） |
| `entries[].adopted` / `adoptedBy[]` | **锚点数字是否被采纳** = 匹配到的规则里至少一条带 `then.damage_min` 或 `then.kills === true`；`adoptedBy` 列出这些规则键 |
| `entries[].damageMinValues[]` / `maxDamageMin` | 匹配到的规则的 `damage_min` 分布（去重升序）/ 上界 |
| `entries[].damageMinCoversAnchor` | `maxDamageMin ≤ 锚点 damage`；**锚点 damage 缺失或树中无 damage_min ⇒ null（不可读作 false）** |
| `entries[].killsRuleKeys[]` | 匹配到的规则里 `then.kills === true` 的规则键 |
| `totals` | `killMathEntries` / `referencedEntries` / `adoptedEntries` / **`adoptionRate`**（= adopted/总条数；**0 条 ⇒ null，不得读作 0%**）/ `rulesTotal`（global+phase+intent 局部；不含 opening——opening 无 `then`）/ `matchedRules` / `damageMinRules` / `killsRules` |
| `notes[]` | 机读护栏（本字段不构成判据；`adopted=false` 不是错误） |

**匹配口径（机械、不需卡面事实表）**：① 两侧都有 `skill_def_id` ⇒ 只认**精确相等**（P5 增量的锚点侧 `skillDefId` vs 规则 `then.skill_def_id`）；② 否则按 `skill_type` 兜底，锚点侧 legacy `normal`/`elemental` 规范化为计划侧 `normal_attack`/`elemental_skill`；③ 角色对齐走既有技能归属判据（规则 `when` 的 `self.active.defId == <id>`，与 fields-lint 第 ④ 类同源）——守卫与锚点 `characterDefId` **冲突则丢弃该规则**；规则**无**守卫时保留但 `characterGuard: false`（证据弱一档，**不是错误**）。非 `useSkill` 规则一律不参与。

**零判定变化（本阶段的硬约束）**：不产生任何 issue / warning，不进 author 重试、不进 `firstAttemptIssues`、不改 `status`；`attachAnchorLinkage` 的任何异常（文件缺失 / JSON 破损 / 权限）都被吞掉并只打一行日志，**不影响退出码与产物**。**采纳率是读数不是判据**——策略有权不用某个锚点斩杀线（这正是提案强调「锚点未采纳不是错误」的原因）。

**断点与读法**：`linkage` 是**增量可选键**，跨 2026-09-19 前后对照时旧旁档该键缺失（读作 n/a，**不得读作采纳率 0**）；`computedAt`/`planId` 随 run 变化，做跨代聚合时只取 `totals.*` 与 `entries[].{matchBy,referenced,adopted,damageMinValues,killsRuleKeys}`。`totals.rulesTotal` 的口径（不含 opening）与 `collectRuleKeys` 的「计划有 opening 条目时纳入 `opening:0`」不同，二者不可互推。

## Alternatives considered

原文未记录独立的备选清单。若干条目在正文内交代了取舍：§10.17 明确「不选『阈值过滤 + winRate』」而选 noopShare 升序 + 5pp 容忍带、带内次键 winRate、id 字典序兜底（理由 = d7 整臂可全是刷子树，硬阈值会清空整臂且胜率被平局污染）；§10.20 记录了口径取向 = 保留「残余下偏估计」并叠加可见源下界修正，而不是改成无偏估计。这些取舍表述逐字保留在 `## Decision` 内。

## Consequences

- 本批引入的口径断点随原文一并落档：§10.16 的三种历史判据（现行三项式 / 符号写反 / 方向无关宽松式）与各自污染面、§10.21 的 coverage/fallback 分母变更、§10.22 的相位并集幻影读数作废、§10.23 的「归档计划可能由合法转非法」、§10.24 的 fields-lint 口径断点。跨这些断点比较读数前必须先读对应条目。
- §10.19 的强度闸是先独立 CLI、后内接 reflect 的两步走形态；两态并存期的读数不可混用。
- 逐字原文为唯一真源；`oracle-free-harness-metrics.md` §10 只保留摘要表与指向本文件的链接。
