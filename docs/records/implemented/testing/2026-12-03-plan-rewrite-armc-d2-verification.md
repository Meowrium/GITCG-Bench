# Agent Note: 分层全量重写命令 plan:rewrite 与 Arm C d2 三轮迭代验证

Status: implemented —— plan:rewrite 已落地并在 Arm C d2 上完成单卡组全量重写与三轮迭代验证

本文档记录新增的分层全量重写命令 `plan:rewrite` 设计实现，以及在 `Arm C d2 r4` 上完成的 `base → rw0 → rw1..rw3` 单卡组验证结果与思维链审计。实现代码位于 [run-plan-rewrite.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.ts)、系统提示词位于 [rewrite-system.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/rewrite-system.md)、单元测试位于 [run-plan-rewrite.test.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.test.ts)，实验编排脚本位于 [rewrite-smoke-armc-d2-20261203.ts](../../../../packages/gi-agent/scripts/ops/rewrite-smoke-armc-d2-20261203.ts)；实验产物与汇总报告保存在运行产物目录 `packages/gi-agent/output/rewrite-smoke-armc-d2-20261203/`（不纳入版本控制），主要汇总文件为 `rewrite-smoke-summary.md` 与 `rewrite-smoke-summary.json`。

## Problem

局部增量补丁在多轮演化后容易陷入局部最优并积累优先级债，需要一个能在不依赖外部 oracle 的前提下清零重构决策树的机制。此前的 `Arm C d2 r4`（重云/雷电将军/申鹤，`v4.0.0`）在同卡组镜像中相对 `Arm B d2` 仅取得 `38.3%` 得分率（`p=0.006`），`general` 层优先级已被多次补丁分割至 `1..37`（含 `30.25/30.5/30.75`），仅靠 `plan:reflect --patch` 的微调难以重排整体架构。同时需要通过实证确认两件事：受测模型 `deepseek-flash` 能否在思维链中基于 engine-only 对战记录完成准确的口头反事实推理，以及重写后再接 3 轮常规 patch 迭代的综合效果。

## Decision

新增注册在 `packages/gi-agent/package.json` 的 `plan:rewrite` 命令，采用“历史决策树与全卡面信息 + engine-only 对战统计与轨迹 → 口头反事实诊断 → 清零重构 `GamePlanV1`”的两阶段流程，并与 `P0B + P1` patch 迭代配合使用。

- 阶段 A 重写 `general`：入口 [run-plan-rewrite.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.ts) 向模型注入历史 `general` 全文、各 `single` 层结构摘要、通过本地 `RepositoryAuthorAssets`（`v4.0.0`）渲染的本方与全部对手完整卡面描述（零网络读取，避免被旧树引用牌锁死），以及全部对手组的 engine-only 战绩与决策点证据；提示词 [rewrite-system.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/rewrite-system.md) 要求模型在思维链和结构化字段 `counterfactualDiagnosis[]`（至少 2 条实证锚定记录）中完成反事实诊断后输出 `revisedPlan`，每次 `draft` 或 `final` 提交均执行 `validateGamePlan`、`P0B`/non-blocking lint 与同语料静态回放动作变化率统计。
- 阶段 B 并行重写 `single:0/1/2`：以刚生成的 `general` 产物、对应历史 `single:<label>`、双方完整卡面和对应对手组证据为输入，并行生成针对性特化层（先检查 `single` 再回落到 `general`）。
- 验证实验设计：通过 [rewrite-smoke-armc-d2-20261203.ts](../../../../packages/gi-agent/scripts/ops/rewrite-smoke-armc-d2-20261203.ts) 在 `Arm C d2 r4`（`portfolioId=97fa94227ea3`，`general=fc1a3ec6b957`，`deepseek-flash`，`thinkingEffort=max`，`maxTokens=65536`）运行单卡组验证。先以 `base` 跑 48 局训练对局（对 `Arm C d0 r4`、`Arm C d1 r4` 与自镜像各 16 局，独立种子 `30000000..`），调用 `plan:rewrite` 产出 `rw0`（`portfolioId=034b8e120ec2`，`general=6ea36321ff49`，此步 `P1` 接受闸仅作观测记录而不回滚），再基于 `rw0` 连续执行 3 轮 `plan:reflect --patch --turns 10 --compression-prompt off` 配合 `P1` 接受闸得到 `rw1..rw3`（`277c014a0251`、`92e8c1819bcc`、`d472da7fd86d`），最后全部检查点在零 LLM 调用的独立留出集（`H_main` 种子 `29000000..29000031` 每格 64 局，`H_mirror` 种子 `29200000..29200063` 每格 128 局）上统一评测，采用 `(wins + 0.5 * draws) / games` 与 1000 次 cluster bootstrap（原假设 0.500）检验显著性。

## 定量评测结果

单次全量重写 `rw0` 将对全局对照组 `Shared r0` 的得分率提高 11.3 个百分点并在同卡组镜像中直接追平最强参照版本 `Arm B d2 r4`，后续 3 轮 patch 迭代进一步抬升了训练池内对手胜率。

### 全轨迹主表

下表汇总独立留出集 `H_main` 与 `H_mirror` 共 34 格的完整对局读数（数据来源 `packages/gi-agent/output/rewrite-smoke-armc-d2-20261203/rewrite-smoke-summary.md` 与 `rewrite-smoke-summary.json`）：

| 检查点 | vs Arm C d0 (64g) | vs Arm C d1 (64g) | Pooled vs Arm C (128g) | 镜像 vs Base (128g) | 镜像 vs Arm B d2 (128g) | 镜像 vs r0 (128g) | 综合 vs r0 (256g) |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Arm C d2 r4 `base` | `26.6%` (`17/47/0`, p=0.002) | `46.9%` (`30/34/0`, p=0.653) | `36.7%` (`47/81/0`, p=0.002) | — | `38.3%` (`49/79/0`, p=0.006) | `55.5%` (`71/57/0`, p=0.216) | `54.3%` (`139/117/0`, p=0.172) |
| Full Rewrite `rw0` | `35.9%` (`23/41/0`, p=0.018) | `67.2%` (`43/21/0`, p=0.004) | `51.6%` (`66/62/0`, p=0.787) | `52.3%` (`67/61/0`, p=0.605) | `49.2%` (`63/65/0`, p=0.967) | `64.1%` (`82/46/0`, p=0.002) | `65.6%` (`168/88/0`, p=0.002) |
| Post-Rewrite `rw1` | `40.6%` (`26/38/0`, p=0.054) | `65.6%` (`42/22/0`, p=0.004) | `53.1%` (`68/60/0`, p=0.543) | `50.8%` (`65/63/0`, p=0.949) | `44.5%` (`57/71/0`, p=0.208) | `58.6%` (`75/53/0`, p=0.022) | `61.7%` (`158/98/0`, p=0.002) |
| Post-Rewrite `rw2` | `45.3%` (`29/35/0`, p=0.418) | `56.3%` (`36/28/0`, p=0.348) | `50.8%` (`65/63/0`, p=0.959) | `61.7%` (`79/49/0`, p=0.008) | `46.9%` (`60/68/0`, p=0.509) | `62.5%` (`80/48/0`, p=0.004) | `60.9%` (`156/100/0`, p=0.002) |
| Post-Rewrite `rw3` | `42.2%` (`27/37/0`, p=0.212) | `64.1%` (`41/23/0`, p=0.020) | `53.1%` (`68/60/0`, p=0.474) | `58.6%` (`75/53/0`, p=0.070) | `49.2%` (`63/65/0`, p=0.967) | `58.6%` (`75/53/0`, p=0.042) | `57.8%` (`148/108/0`, p=0.010) |

分格子对 `Shared r0` 明细（`vs_r0_d0` / `vs_r0_d1`）：`base` 为 `50.0% / 56.3%`；`rw0` 为 `59.4% / 75.0%`（`p=0.002`）；`rw1` 为 `64.1% / 65.6%`；`rw2` 为 `56.3% / 62.5%`；`rw3` 为 `53.1% / 60.9%`。`base` 的 `48` 局训练对局初始战绩为 `2-vs-0: 6W/10L`、`2-vs-1: 5W/11L`、`2-vs-2: 8W/8L`。

### 核心定量结论

- 单次全量重写 `rw0` 带来幅度最大的一跃：对 `Shared r0`（256 局）从 `54.3%`（`p=0.172`）提升 11.3 个百分点至 `65.6%`（`168W/88L`，`p=0.002`，`Δ=+0.313`，`95% CI [0.195, 0.430]`），平均对局回合从 `6.25` 缩短到 `5.54`（对 `base` 镜像降至 `5.01` 回合）；对 `Arm B d2` 镜像从 `38.3%`（`p=0.006`）直接追平至 `49.2%`（`63W/65L`，`p=0.967`，+10.9 个百分点）；对强敌 `Arm C d0/d1`（128 局）从 `36.7%`（`p=0.002`）提升至 `51.6%`，其中对 `Arm C d1` 从 `46.9%` 升至 `67.2%`（`p=0.004`）。
- 下游三轮常规 patch 迭代（`rw1..rw3`）均在 `P1` 接受闸第 1 次尝试即通过，逐步加强了针对训练池对手的特化表现：`rw0` 的 `P1` 观测值为 `wouldAccept=true, mirror=62.5%, crossΔ=+37.5pp, combined=75.0%`；`rw1` 为 `ACCEPT`（`mirror=56.3%, crossΔ=0.0pp, combined=53.1%`）；`rw2` 为 `ACCEPT`（`mirror=56.3%, crossΔ=-6.3pp, combined=50.0%`）；`rw3` 为 `ACCEPT`（`mirror=50.0%, crossΔ=+12.5pp, combined=56.3%`）。对 `Arm C d0` 从 `35.9%` 升至 `45.3%`（`rw2`）与 `42.2%`（`rw3`）；对 `base` 镜像在 `rw2` 达到 `61.7%`（`p=0.008`）、`rw3` 为 `58.6%`；`rw3` 综合对强敌 `Arm C d0/d1` 保持 `53.1%` 且打平 `Arm B d2`（`49.2%`），但对不在训练池中的 `Shared r0` 从 `65.6%` 回吐至 `57.8%`。

## 结构变化与资源消耗

`rw0` 在四个策略层合计改动过半数的历史静态回放决策，并将 `general` 原本碎裂的优先级体系整理为 5 段清晰结构；全过程无产物触发 `salvaged: true`。

### 四层重写对比

| 层 | planId (`old → new`) | 规则 / 条件谓词变化 | 静态回放动作变化率 | 静态 fallback 变化 | 轮次 / Token（prompt / comp / reasoning / cached） |
| --- | --- | --- | :---: | :---: | --- |
| `general` | `fc1a3ec6b957 → 6ea36321ff49` | `36→42` rules / `119→168` preds | `830/1570 (52.9%)` | `12.2% → 8.0%` | 1 turn / `380,684` / `62,544` (`r=51,270`, `cached=380,544`) |
| `single:0` | `a8c7271d1956 → dd0f7c679e1d` | `7→7` rules / `54→59` preds | `319/536 (59.5%)` | `11.8% → 8.2%` | 2 turns / `310,722` / `78,215` (`r=66,602`, `cached=304,256`) |
| `single:1` | `f8be8a68e8d5 → dbe8ebe42f8f` | `8→8` rules / `43→74` preds | `359/540 (66.5%)` | `12.6% → 8.7%` | 4 turns / `602,248` / `84,087` (`r=58,167`, `cached=458,624`) |
| `single:2` | `b91fa43350fe → 6ab3df343ae0` | `6→4` rules / `56→41` preds | `251/494 (50.8%)` | `12.3% → 6.9%` | 2 turns / `293,846` / `81,503` (`r=76,436`, `cached=164,352`) |

下游 `rw1..rw3` 的训练消耗（来自 `reflect.harness.r1..r3.json`）分别为：`r1` 7 turns（2 patches，`prompt=2,637,677` / `comp=101,208` / `reasoning=79,168`）、`r2` 5 turns（2 patches，`prompt=1,828,186` / `comp=105,305` / `reasoning=86,665`）、`r3` 9 turns（5 patches、3 modules，`prompt=3,640,055` / `comp=146,303` / `reasoning=122,858`）。

### rw0 架构重构要点

- `general` 五段重构：将原本经过多轮补丁后混杂在 `1..37`（含 `30.25 / 30.5 / 30.75`）的规则重排为 5 段职责分明的结构：① 将斩杀阈值从 `hp<=7` 放宽至 `<=8`（配合加攻爆发预览斩杀），把 `333002 仙跳墙` 扩展至 `1107 申鹤`；② 把抗伤切人（`8..10`）从原 `p30.5` 整体提到经济牌与调和之前，补齐莲花酥 `dice.total>=1` 与 `satied==false`；③ 补入 `332006 交给我吧`（`p13`）与切申鹤、清理 `331101` 冗余闸门、添加 `supports.count<=3` 满位保护、淘汰低效的 `322001 派蒙` 与 `331802 岩与契约`，并修复 `312004`/`333006` 缺少 `alive==true` 的问题；④ 用 `forbid: [330002,331101,333002]` 加 15 项精细 `prefer` 梯度替代旧 `duplicates_only`（`p30/31`）与碎片规则；⑤ 为战技与爆发增加 `combatStatus.has.111041/111042` 与 `summons.has.114071` 防重放保护，补充显式普攻与回合末 2 骰莲花酥尾盘规则。
- `single:0/1/2` 互补重构：三层均补全了此前空缺的 `chooseActive=[1104]`、`mulligan` 与 `reroll`；`single:0` 新增 `self.canAfford.11043.withinTunings.2 == false`，防止切人抢占可调和达成的爆发点；`single:1` 重写整套防爆发吃菜与调和护牌规则；`single:2` 移除自我卡死的 `hp>=8` 限制并补入高血量破防规则。

## 思维链反事实推断审计

逐行核查 `packages/gi-agent/output/rewrite-smoke-armc-d2-20261203/portfolios/d2/rewrite.general.reasoning.jsonl` 与 `rewrite.single.{0,1,2}.reasoning.jsonl` 后确认：模型引用证据真实无捏造，且 5 项关键反事实推算经引擎机制核验全部正确。

### 证据锚定与按需查询

- 证据逐字锚定：思维链中引用的 `2-vs-1/game-0005 seq7`（`dice[electro1+omni1/2] | hand 4[330002,331102,322001,323004] | support[寻宝仙灵(clue=1),刘苏*(usage=2)] | status[重华叠霜领域#111041(duration=2)] | <fallback>`）、`2-vs-0/game-0005 seq7`（`thenMiss:general:global:27+general:global:29`）以及 `2-vs-0/game-0003 seq10/16/24-25` 均与输入提示词原文一致。
- 工具调用分化：`general`、`single:0` 与 `single:1` 仅靠首轮注入上下文即完成诊断（`moduleRequests.total: 0`），`single:2` 主动发起 4 次 `request_modules` 钻取（`rule_drilldown` 3 次、`decision_detail` 1 次）。

### 经机制核验的口头反事实推理

1. 优先级竞态推演（`general`）：追踪 `2-vs-0/game-0003 seq24-25` 中 1 HP 面对斩杀却先打提米与运筹帷幄的行为，逐条检查 `general:6`（缺 `333003`）→ `general:30.5`（抗伤切人本应触发）→ 定位到 `general:17 < 30.5` 抢先触发，据此将抗伤切人移到经济牌上方。
2. 2 骰残局费用与收益反事实（`general`）：针对 `2-vs-1/game-0005 seq7`，模型核算 `331102 粉碎之冰`（1 冰骰，万用可付）推演出“打出 1 冰骰增伤后仅剩 1 骰，无法支付 3 骰普攻，增伤效果作废”，并结合 `2-vs-0/game-0005 seq9` 得出只有 1 同色快动减伤（莲花酥）才有正收益，随后将其写入尾盘规则。
3. 调和可达性与 `kills: true` 抢占算术（`single:0`）：识别到优先级 3 切人会打断 30+ 调和爆发后补充 `self.canAfford.11043.withinTunings.2 == false`；同时核对重云普攻（2 至 3 伤）与雷电将军爆发（3 伤）和 `general:1` 斩杀优先级的冲突，补上 `opponent.active.hp >= 4/5/6` 限定条件。
4. 对手牌组结构自纠（`single:1` Turn 4）：被 lint 提示后回查对手一斗/芭芭拉/诺艾尔完整牌表，推论得出对手牌组无额外充能牌、`response.burst` 应为 0 并改用 `holdP` 针对实存卡牌；同时核算 `333002`（2 异色）+`331102`（1 冰）+爆发（3 冰）=6 骰时发现 `satied==true` 死锁风险并主动补齐 `anyOf`。
5. 镜像免伤数学与主客视角纠偏（`single:2` Turn 2）：准确推算 12 伤被莲花酥减伤 3 点后变为 9 伤，并结合 `7+2=9` 与 8 HP 预览斩杀线的交互把破防规则收窄到 `hp == 9`；同时自我纠正了对申鹤召唤物 `箓灵` 增伤主客视角的误读。

### 残留问题与下游迭代摩擦

- 文案与低频条件残留：`plans/general.r0.json` 的 `chooseActive.reason` 仍留有一句已过时的 `(+1)` 文字说明（思维链内部其实已纠正）；`single` 层的部分 `opp.estimate.*` 中阶条件在静态回放中缺少真实揭示记录，后续 `r1..r3` 未能形成实证校验。
- 下游协同与无效摇摆：`r1..r3` 修复了 `rw0` 的局部优先序冲突（如 `r3` 新增 `p2.5 / p3.5` 爆发前吃莲花酥与 `general:4` 错开）和 `single:0:6/7` 的死条件，但 `r1` 与 `r2` 把较多补丁预算耗费在 `then.discard` 禁弃名单的反复调整上（`r3` 才退回宽松排序，且 `single:1:23` 仍遗留过时 `forbid_def_ids`）。

## Alternatives considered

- 继续只运行 `plan:reflect --patch` 增量补丁：实现成本低，但面对 `general` 已被多轮补丁割裂的 `Arm C d2 r4` 时，微调难以整体重排优先序与重构调和表。该方案保留作为常规演进主力，不单独承担结构破局角色。
- 单次上下文同时重写 `general` 与全部 `single` 层：省去两阶段调度，但单次上下文过长易造成 `general` 与特化层职责混淆，且无法让 `single` 精确对齐新 `general` 的优先级边界，故采用先 `general` 后并行 `single` 的两阶段流程。
- 在重写输入中注入外部 oracle 估值指标：虽可加速定位错误动作，但违背项目 engine-only 演化约束，难以区分模型自身的对战推理能力与外部先验泄漏，因此严格限定仅使用 engine-only 战绩、轨迹与卡面文本。

## Consequences

- `plan:rewrite` 可作为演化环路中的周期性重构算子接入工程流程：推荐每演化 K 轮（例如第 4 轮），或在连续 2 轮 `P1` 出现 `keep-parent` 或跨卡组停滞时触发 1 次 `plan:rewrite`，平时仍由低成本、稳健的 `plan:reflect --patch` 与 `P1` 接受闸负责局部爬坡。
- 所有 `plan:rewrite` 产出应保留 `P1` 接受闸兜底，防止偶发重写退化直接进入主链；本实验仅将 `rw0` 的 `P1` 设为观测以分离评估其裸效果，正式接入时需按闸门裁决决定是否保留。
- 从 `rw0` 到 `rw3` 对不在训练池内的 `Shared r0` 胜率由 `65.6%` 回落到 `57.8%` 表明，全量重写后再接窄对手池 patch 迭代仍会发生过拟合偏移，后续在重用该组合时应扩充 `P1` 或训练对照池中的异构对手比例。
- 本实验仅在单一模型（`deepseek-flash`）和单一卡组（`Arm C d2`）上验证了 1 次全量重写接 3 轮迭代，跨卡组通用性与长期稳定性仍需在多卡组对照实验中继续检验。
