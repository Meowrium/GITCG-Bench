# Agent Note: ME2 意图内 `declareEnd` 陷阱消融与 `predictions` 缺省补齐验证

Status: implemented —— 确定性修复已合入并完成零成本因果消融与配对复盘导出

## Problem

在 [2026-12-25-me2-guardrails-ab-results.md](./2026-12-25-me2-guardrails-ab-results.md) 中，`me2Guardrails` 微缩 A/B 暴露出两个高损耗问题：第一，场景 1（`v3-me-tool-prob g3`）的 `B1-1-guarded` 四棵合法树全部严重退步（合并 `-40.848 pp`），虽已消除初选时序违规但仍出现 `187` 次胜转负；第二，全部 `11` 棵被生产校验拦截的候选树中，`10` 棵包含 `predictions is required`（其中 `8` 棵**仅**因缺 `predictions` 被整棵丢弃）。

## Decision

- **补齐缺省 `predictions` 元信息**：在 `v3-population-operators.ts`（提交 `77ccd66ef`）中新增 `DEFAULT_V3_POP_PREDICTIONS`（`winRateEstimate=0.5, expectedRounds=5, confidence=0.5, keyThreats=[]`），`normalizeV3PopArtifactPlan` 仅在 `raw.predictions === undefined` 时补默认值，绝不覆盖显式给出的合法或非法对象。
- **加固 opt-in `me2Guardrails`**：保持默认关闭（`false`），开启时在 `V3_OPERATOR_ME2_GUARDRAIL` 与 `me2GuardrailIssues(plan, { hStar })` 中新增两项检查——拒绝 `intents[].rules[]` 内的无条件 `when: [] -> declareEnd`（阻断 fallthrough 至 `global.rules` 的陷阱）；传入 `hStar` 时检查 `global.rules` 骨架下限（`>=60%`）及 `elementalTuning.discard.forbid_def_ids` 保护集保留率（`>=50%`）。
- **因果消融结论**：`intents[].rules[]` 内无条件 `declareEnd` 是场景 1 `B1-1-guarded` 崩溃的主导根因。仅剥离该陷阱（`patch-A`）即把 `-40.848 pp` 恢复至 `-11.161 pp`（恢复 **`+29.687 pp`**，占原跌幅 `72.7%`）；在此基础上再强制补回 `h1` 全部 `13` 张 `forbid_def_ids`（`patch-AB`）反而略降至 `-12.946 pp`，说明机械强制全集禁调存在过度约束的副作用，残余回退已转为可由人类玩家判断的战术优先级分歧（如 `post_burst_pivot` 抢占 `food_line` 与 `global.rules` 调和）。

## Alternatives considered

- **直接将 `me2Guardrails` 设为默认开启并强制锁死 `h*` 全部 `forbid_def_ids`**：消融显示 `patch-AB` 相对 `patch-A` 整体下降 `1.785 pp`（`2-1` 与 `3-0` 分别回退 `7.143 pp` 与 `3.572 pp`），说明全量禁调会误伤中后期灵活调和；因此维持 `me2Guardrails` 为 opt-in，且不在报告中把 `forbid_def_ids` 强制恢复夸大为独立增益。
- **在 `validateGamePlan` 中放宽 `predictions` 为可选字段**：这会改变所有历史消费方的强契约；改为仅在 `normalizeV3PopArtifactPlan` 中对缺失 `undefined` 补默认值，既挽救了 `8/8` 合法树，又保留了对显式错误 `predictions` 对象的拦截。

## 一、Ablation A：Scenario 1 `B1-1-guarded` 因果拆解

脚本位于 [me2-scenario1-ablation-and-replays.ts](../../../../packages/gi-agent/scripts/analysis/me2-scenario1-ablation-and-replays.ts) 与 [me2-scenario1-ablation-and-replays.test.ts](../../../../packages/gi-agent/scripts/analysis/me2-scenario1-ablation-and-replays.test.ts)（单测 `4/4` PASS，连同 `v3-population-operators` 与 `ports` 合计 `82/82` PASS，`tsc --noEmit --pretty false` 0 错误）。产出目录：`packages/gi-agent/output/me2-scenario1-ablation-20261225/`，版本 `v4.0.0`，`--concurrency 4`，D 盘可用 `21.11 GiB`，耗时 `862.2` 秒，新评估 `1,792` 局 E3 非 H 配对对局，费用 **`¥0`**。

| 版本 | 局数 | `ΔWR` | 95% CI | `W→L / L→W / WW / LL / W→D` | McNemar `p` | `W→L` 首次分歧 |
| --- | ---: | ---: | --- | --- | ---: | --- |
| `raw` | 448 | `-40.848 pp` | `[-48.295, -32.974]` | `187 / 8 / 69 / 180 / 4` | `1.374×10⁻⁴⁶` | 出牌顺序或目标:93，调和:59，换人或治疗:27，意图不同的战斗动作:7，技能或结束回合:1 |
| `patch-A`（仅剥离意图无条件 `declareEnd`） | 448 | `-11.161 pp` | `[-18.319, -4.327]` | `89 / 39 / 171 / 149 / 0` | `1.165×10⁻⁵` | 调和:39，出牌顺序或目标:38，换人或治疗:12 |
| `patch-AB`（另补回 `h1` 13 张禁调） | 448 | `-12.946 pp` | `[-19.828, -6.250]` | `90 / 33 / 169 / 155 / 1` | `1.859×10⁻⁷` | 出牌顺序或目标:55，调和:27，换人或治疗:8 |

逐树效果：`B1-1-guarded-2-0` 从 `-36.607 pp` 恢复至 `+1.786 pp`（`patch-AB` 仍 `+1.786 pp`）；`2-1` 从 `-53.571 pp` 恢复至 `-18.750 pp`（`patch-AB -25.893 pp`）；`3-0` 从 `-27.679 pp` 恢复至 `-9.821 pp`（`patch-AB -13.393 pp`）；`3-1` 从 `-45.536 pp` 恢复至 `-17.857 pp`（`patch-AB -14.286 pp`）。

## 二、Ablation B：`8` 棵缺 `predictions` 被拒候选零成本救援

全部 `8` 棵仅因缺失 `predictions` 被拒的候选树经 `normalizeV3PopArtifactPlan` + `validateGamePlan` 后 **`8/8` 通过校验**。补入后重新计算 B1 与 B2 场景平衡对比：

| 分组 | 局数 | `ΔWR` | 95% CI |
| --- | ---: | ---: | --- |
| `B1_s0_ctrl` | 448 | `-9.598 pp` | `[-20.043, 0.231]` |
| `B1_s0_guarded` | 672 | `-0.298 pp` | `[-8.477, 8.025]` |
| `B1_s1_ctrl` | 672 | `-34.226 pp` | `[-40.972, -26.910]` |
| `B1_s1_guarded_raw` | 448 | `-40.848 pp` | `[-48.295, -32.974]` |
| `B1_s1_guarded_patchAB` | 448 | `-12.946 pp` | `[-19.828, -6.250]` |
| `B2_s0_ctrl` | 224 | `-6.250 pp` | `[-15.217, 1.613]` |
| `B2_s0_guarded` | 224 | `-1.786 pp` | `[-10.268, 6.019]` |
| `B2_s1_ctrl` | 112 | `-30.357 pp` | `[-40.833, -18.750]` |
| `B2_s1_guarded` | 224 | `-0.446 pp` | `[-8.333, 7.422]` |

B1 两场景等权：`raw` 口径为 `ctrl -21.912 pp` vs `guarded -20.573 pp`（差 `+1.339 pp`）；场景 1 采用 `patch-AB` 后为 `ctrl -21.912 pp` vs `guarded -6.622 pp`（差 **`+15.290 pp`**）。

## 三、供人类玩家审阅的配对复盘日志

已导出 6 份中文配对对局日志（位于 `packages/gi-agent/output/me2-scenario1-ablation-20261225/replays/`，索引见 `INDEX.md`），其中：

- `01-raw-declareEnd-trap-WL.md`：直观展示 R3/seq22 时北斗持 5 骰却命中 `intent:post_burst_pivot:global:95` 宣布结束回合。
- `02-raw-tuning-drop-WL.md`：复盘发现该局 R2/seq12 并非弃掉核心牌，而是 `intent:post_burst_pivot` 直接释放普攻抢占了 `global:46` 调和转战技的节奏（亦解释了为何补回禁调未带来净增益）。
- `03-patchAB-s1-remaining-WL.md`、`04-patchAB-s1-gain-LW.md`、`05-s0-guarded-gain-LW.md`、`06-s0-guarded-loss-WL.md`：修复两处确定性缺陷后仍存在的真实战术分歧（如 R3 `兽肉薄荷卷` 普攻连击 vs `利爪与苍雷`、以及 R0 持 `吐纳真定` 时重云 vs 北斗首发），供人类玩家进一步判断策略优劣。

## 四、人类专家复盘结论

人类七圣召唤玩家在模拟器导入 `game_state_log.json`（已补导 6 对共 12 份标准日志）复盘后，确认以下核心事实与策略约束：

- **版本事实核实**：`v4.0.0` 下`吐纳真定`（`211041`，见 [v4.1.0.ts](../../../../packages/data/src/old_versions/v4.1.0.ts) `.until("v4.1.0")`）为 4 冰费，生成`重华叠霜领域`（`111042`）**初始持续回合 +1**（T1 开可覆盖到 T3）且单手剑/双手剑/长柄武器普通攻击伤害 +1。因此持有`吐纳真定`时 T1 重云首发合理；无该天赋或不含持续回合 +1 时，T1 开会导致 T3 领域断档，标准打法应为北斗首发追 3 动攒满充能，T2 开爆发后配合重云战技铺冰领域并以普攻触发超导，T2–T3 结束对局（该对局对先后手不敏感）。
- **场景 1 冠军（`05b27af7f891`）宏观盲区**：无`吐纳真定`时完全未配合重云的`重华叠霜领域`，每次少触发超导即损失额外 3 点收益。在 `02` 与 `03` 两局中，不论普攻节约手牌还是调和战技，未建立冰领域均从开局已偏离正确轴；在 `03` 中，`兽肉薄荷卷`显然应配合普攻节省骰子打出更多动数，却被 `post_burst_pivot`（`entry_priority: 310`）抢占 `food_line`（`300`）强行打战技。
- **方法论约束（`02` 与 `04`）**：自动脚本标记的「首次 RPC 分歧类别」（如 `02`、`04` 均标为`调和`）仅用于定位规则越界或程序缺陷，不能直接等同于策略胜负根因。
- **后续护栏更新**：已在 opt-in `V3_OPERATOR_ME2_GUARDRAIL` 新增第 6 条意图优先级层级约束（新增过渡/收尾/转段意图不得高于核心启动意图的 `entry_priority`），保持 `me2Guardrails` 默认关闭且不进一步收紧 `forbid_def_ids` 的 `50%` 下限。
