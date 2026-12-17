# Agent Note: handValue 两轮迭代（r0/r1/r2）

Status: implemented —— 两轮只改 handValue 的模型修订已按固定协议跑完 960 局，并补上跨轮 on 行为比较；eval 胜负无变化，报告为负结果

本记录是[离线卡牌注释与调和保留价值](2026-11-12-offline-hand-value-tuning.md)的后续：那份记录只验证了单轮 full 批的机制与算术一致性，没有回答“让模型根据过程记录再修订两轮 handValue 会怎样”。实验数据与报告在 `packages/gi-agent/output/hand-value-iterations-20261112/`（运行产物目录，不纳入版本控制），完整读数见该目录的 `EXPERIMENT-REPORT.md`；可复用脚本在 tracked 的 `packages/gi-agent/scripts/ops/hand-value-iteration/`，默认实验根目录为 `output/hand-value-iterations-20261112`、`--root` 可指向改名或复制的目录，标注 harness 复用 `packages/gi-agent/scripts/ops/hand-value-annotate.ts`（不另存副本）。

## Problem

单轮 full 批只给出一个固定版本的 handValue。要判断“模型能否根据上一轮的过程记录把 handValue 改得更好”，至少需要两轮修订，并把修订内样本（dev）与主评价样本（eval）分开；否则同一批 seed 既用于修订又用于评价，读数无法解释。

前一轮汇总还留下一个未验证的叙述：r1 与 r2 的 eval 胜负逐格相同，于是被写成“三轮没有可分辨差异”。胜负相同是粗粒度读数：它不能说明 r1 与 r2 的行动序列是否相同，也不能说明 r0→r1 的弃牌改选是否真的发生过。需要一个新的只读比较，按完整决策序列回答“行为是否完全相同”，并明确它不是价值指标。

## Decision

按预先写定的协议执行三轮，全部使用同一个 commit `8d46c2ed3`：r0 是现有两份标注计划，r1 用 r0 的 on 臂 + dev seeds 过程记录由 deepseek-flash / qwen3.8-flash 各自修订一次，r2 用 r1 的同一范围记录再修订一次。每轮 2 模型 × 2 对手 × on/off × 40 局 = 320 局，三轮共 960 局。轮内 on/off 是机制对照；跨轮 on/on 与 off 跨轮是行为比较；no-op on 控制只验证环境。结论以 eval（每模型后 10 个 seed 簇）为主，dev 只标为修订内样本，不合并三轮，不报告“最佳轮”。

新增 `packages/gi-agent/scripts/ops/hand-value-iteration/cross-round-on-behavior.ts` 作为只读比较：对每格 r0/r1、r1/r2、r0/r2 逐局比较 `method`、`sigHash` 与完整 `chosen` 负载（含 `discardDefId`、`removedDefIds`、技能/卡牌与目标、预览等字段；对象键序规范化；排除 planId 等文件级元数据），并用 off 比较的字段集复算一遍。它报告完全一致局数、决策点 mismatch 与首个分歧位置；分叉后的总 mismatch 只用于判断行为是否完全相同，不作价值、强弱或胜负读数。

### 执行与模型调用

三轮 `run-record.json` 都记 `commitStable=true`、`dirty=false`、8/8 臂、`failed=false`；`validate-<round>.json` 三轮 ok（on/off 同 plan 文件 sha256、config 除 handValue/outDir 外一致、对手 sha 与 gameVersion/traceSignatures/concurrency 一致、8 臂各 40 局、seed 切分固定）。

四次修订都是真实模型调用：deepseek-flash 在 r1 用 1/8 轮（prompt 29752 / completion 23199 / reasoning 21807），在 r2 用 2/8 轮（61975 / 48798 / 46233）；qwen3.8-flash 在 r1 用 2/8 轮（91580 / 41433 / 40395），在 r2 用 2/8 轮（87589 / 39987 / 38948）。四份计划都是 `final`、`admissible=true`、`changedTopLevelKeys=["handValue","planId"]`；`parentPlanId` 保留标注时的原值作为谱系链，基计划 planId 另记在 `plans.lock.json`。

反馈包只来自上一轮 on 臂 + dev seeds 的过程记录（当前 handValue、候选、chosenDefId、硬保护面、pending 明细与兑现）；不含胜负、off 臂、eval 逐局或另一模型数值。r1 反馈的 sha256 是 deepseek `4f1d7ef8…` / qwen `20e2405d…`，r2 是 `4c31a8c0…` / `579abb4e…`；r2 的 qw 反馈在 dev 上没有 pending 点。

### 读数

eval 四格 on/off 胜负在三轮逐格完全相同：ds plan 9-11 / 9-11，ds baseline 18-2 / 18-2，qw plan 6-14 / 6-14，qw baseline 16-4 / 16-4。轮内配对 0.5 记分差全部 0，95% seed 簇区间都包含 0（ds 两格 `[-0.15, 0.15]`，qw 两格 `[0, 0]`）；跨轮 on/on 的胜负配对差也全部 0，区间全部 `[0, 0]`。all 与 dev 的逐格胜负同样三轮相同；ds plan 在 all 是 on 24-16 / off 23-17（+1，0.0250，`[-0.075, 0.125]`），在 dev 是 15-5 / 14-6（+1，0.0500，`[-0.1, 0.2]`），其余格配对差 0。逐局核对 8 臂（on + off）的 winner 与回合数，r0/r1/r2 之间 0 差异。

pending 每轮只有 4/320 个点：r0 是 dev ds plan 1 个 `sort_only`、eval ds baseline 2 个 `cancel`、eval qw plan 1 个 `proceed`；r1/r2 是 dev ds plan 1 个 `sort_only`、eval ds baseline 2 个 `proceed`、eval qw plan 1 个 `proceed`。r0 的 2 个 cancel 在 r1 变为 proceed；ds baseline 的价值选牌点数由 62 变为 65，新增点都在 eval，dev 保持 29。硬保护违例、弃牌后引用失效、keep/gain/不等式重算 mismatch 三轮都是 0；plan 对手逐局 side1 planId 40/40；对手资格四格 pass。

### 行为比较

on 臂每格 40 局，r0-r1 与 r0-r2 的读数相同：完全一致局为 32 / 38 / 31 / 37（ds plan / qw plan / ds baseline / qw baseline），决策点 mismatch 为 60 / 8 / 116 / 23；相同局面上共 22 个决策点不同：20 个仅弃牌 defId，2 个是 `useSkill`→`elementalTuning`（r0 均 cancel、r1 均 proceed）：`20280124:0` idx 25，r0 `useSkill`（14011）→ r1 `elementalTuning` 弃 312201；`20280127:0` idx 6，r0 `useSkill`（17031）→ r1 `elementalTuning` 弃 332001；首个分歧分别是 `20280117:0` idx 18（322017→332001）、`20280211:0` idx 37（332009→332001）、`20280114:0` idx 30（332001→312201）、`20280213:0` idx 21（332009→332001）。ds baseline 有 2 局决策条数不同，但回合数与胜负未变。

r1-r2 是另一种结果：四格 160/160 局、5616 个决策点的 `method` / `sigHash` / 完整 `chosen` 逐点相同，mismatch 为 0。handValue 门槛决策投影（status / chosenDefId / protectedDefIds / tuning 判定）也 0 差异；但候选 `keep` 在 56 / 88 / 65 / 84 个点不同（ds plan / qw plan / ds baseline / qw baseline），`minKeep` 在 3 个点不同。因此 r1 与 r2 在**决策层**完整相同，在**记录的价值数值层**不同：r2 的修订没有改变这 160 局 on（以及 160 局 off）中的任何一次弃牌、门槛判定或胜负。这个结论只覆盖本样本，不能外推到其他牌组、对手或 seed。

r0→r1 另有 24 个同状态点的 handValue 门槛投影变化：22 个是 chosenDefId 改变（20 个仅弃牌 defId + 2 个 `useSkill`→`elementalTuning`，r0 均 cancel、r1 均 proceed），另 2 个只是 tuning 记录变化（`20280120:1` 的 `sort_only`、`20280229:0` 的 proceed `gain` 5→6，来自 reactionBonus / margin 改动）。这些变化没有翻转任何一局的 winner。

off 跨轮：实际比较 r0 vs r1、r0 vs r2，各 4 格共 8 个比较、各 40 局，每比较 1287 / 1473 / 1315 / 1501 个决策点，mismatch 全部 0，无缺局；r1-r2 由传递性成立，未单独比较。no-op on：仅 plan-opponent 的 ds-d4 / qw-d4 两格（不含 baseline-opponent）；r1/r2 各用 r0 on 计划跑前 3 个 seed × 双座次（ds 6 局/193 点、qw 6 局/219 点），与 r0 on 的逐点决策序列（off 字段集）0 mismatch，2/2 ok；该控制只验证环境，不进入模型反馈。

## Alternatives considered

- **继续用 eval 胜负判断 r1/r2 是否相同**：不采用。胜负是粗粒度结果，相同胜负可能对应不同的弃牌与轨迹；本次新增逐点完整决策序列比较，才把“r1/r2 相同”限定到决策层。
- **只比较 handValue 汇总计数（价值选牌点数、pending）判断修订效果**：不采用。r0→r1 的计数变化只能说明程序路径变了，不能说明决策变了；计数相同也不保证弃牌逐点相同。逐点比较与计数并列报告，二者不互相替代。
- **在 r1 结果出来后提前停止或只跑一轮**：不采用。协议预先固定两轮修订与 960 局，按结果决定轮次会引入选择。
- **把三轮当独立样本合并，或挑读数最好的一轮**：不采用。三轮共用计划谱系、seed、对手与版本，样本不独立；挑轮会把噪声写成效果。
- **让反馈包含 eval、胜负或另一模型数值**：不采用。那会把主评价与结果泄漏进修订输入，破坏 dev/eval 边界。反馈固定由 `feedback.ts` 生成，只含上一轮 on+dev 过程记录。
- **为跨轮比较重新跑一批新 seed 或换对手**：不采用。跨轮必须固定 seed、对手与游戏版本；换样本会把版本差异混进轮次差异。
- **把行为比较的 mismatch 总数当价值指标**：不采用。轨迹分叉后位置不再对应同一局面，总数只能回答“是否完全相同”；首个分歧与“仅弃牌差”才是可解释的描述量。

## Consequences

- 本实验没有胜率提升或损害的证据：eval 四格逐格不变，轮内与跨轮配对区间都包含 0。ds plan 在 all/dev 的 +1 胜与 0.0250/0.0500 记分差不构成可分辨差异。
- r1 与 r2 的计划 sha、planId 与 handValue 数值都不同，但决策层行为相同；不能把 r2 说成 r1 的副本，也不能说 r2 的修订产生了行为效果。反过来，r0→r1 确实改变了 22 个决策点（20 个仅弃牌 defId + 2 个 `useSkill`→`elementalTuning`）与 24 个门槛投影，却没有改变任何一局胜负——这正说明“决策变了”与“胜负变了”是两个读数。
- 行为比较只在 `(seed, planSide)` 对齐的整局上逐位置比较；分叉后的 mismatch 不是独立决策数。它不比较候选 `parts` 的全部权重，也不验证静态 `allow_def_ids` / `forbid_def_ids` / `duplicates_only` 在运行期被正确应用。
- pending 每轮只有 4 个点，dev 反馈里没有 cancel/proceed 样本；门槛判定的效果没有被本实验识别。eval 的 cancel/proceed 点不进入反馈，模型看不到它们。
- r0 的离线标注早于 H1 回退线定稿，`tuning` 的四个系数没有针对这条回退线重新校准；本实验只验证机制与算术一致，不证明系数适配或可外推。
- gain 重算只验证 trace 的 `intended` / `direct` 与三个权重到 `gain` 的算术一致性，不是从 state 重新生成 preview；`[0, 0]` 区间只表示本样本内所有 seed 簇的配对观测相同，不证明机制等价。
- 新增脚本与测试不改变运行期代码：`src/` 未改；`packages/gi-agent/scripts/ops/hand-value-iteration/` 收纳 11 个可复用脚本（build-round / feedback / annotate-round / run-round / validate-round / freeze-round / noop-control / analyze-runs / cross-round-off / cross-round-on / cross-round-on-behavior）与 3 个测试，harness 复用 tracked 的 `scripts/ops/hand-value-annotate.ts`；实验数据与报告仍是 gitignored 运行产物。记录层不复述全部表格，读数以实验目录为准。
- 覆盖范围只有两棵 d4 计划与雷泽 / 重云 / 北斗对手、`v4.0.0`、GamePlanV1；不覆盖其他牌组、对手、版本或 GamePlanV2。
