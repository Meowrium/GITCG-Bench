# Agent Note: 回合末零收益打出（late-play）的机械检测与修复阶梯

Status: proposed —— 阶梯中 P0（只读检测器与读数内核 `late-play.ts`）与 P4（reflect 的 `# Late-play evidence` 证据段、fields-lint 第 ⑭ 类 `play-timing`）已落地，并已跑过四族 × 三代 reflect 与起草侧 A/B 验证；P1 的接管面按 P1-b 读数不扩；P2（`self.canActAgainThisTurn`）已按「行动窗口下界」口径落地（2026-11-09），P3（A 类布尔微搜索）未实施。检测与打分全程 advisory，不阻断、不改写任何现有代码路径与产物 schema

> 日期：2026-10-20 · 范围：`packages/gi-agent/src/runtime/plan-oneshot/`（检测与打分）、`packages/gi-agent/src/runtime/adapters/`（P3 微搜索）
> 相关前作（必读）：`docs/records/implemented/feature/2026-10-03-spend-planner.md`（同族问题的定性：「打分/兜底层缺一个资源感知的选择函数」）、`docs/records/archived/feature/2026-09-30-route-a-gated-search.md`（搜索洗清、瓶颈定格在叶值质量）、`docs/records/archived/testing/2026-08-29-why-llm-plan-weaker-than-nn.md`（时机三字段一轮反思零使用）

## 0. 定位

症状：接近回合结束时，打出**本回合不会被触发/使用**的手牌。这类「时机类失误」在审计与观战中反复被肉眼指认，但管线里没有任何机械读数能量它——没有读数，reflect 就只能凭叙事修，修了也无法证伪（LLMDeckKnowledge 被弃的正是这个理由：不可执行 ⇒ 不可证伪）。

本方案是一个五步阶梯：**P0 只读检测 → P1 打分修复 → P2 表达补字段 → P3 微搜索 → P4 闭环**。顺序是本方案的一部分：先测量再修（INFRA-DIAGNOSIS 先例——「27/28 个 fallback 点都有正值动作」是审计出来的，不是猜出来的），每一步独立交付、可单独叫停。

**边界（沿用口径文档 §8）**：本文一切读数建议都是过程读数；强度裁决仍归 `plan:gate` / `plan:arena` 配对胜率口径，N≥20、多种子纪律不变。检测器全程 advisory-only，同 lint 的 advisory 纪律，永不阻断对局与写入文件。

## 1. 先把「病」定义准：三类拆分与合法反例

「本回合没触发」本身不是病——骰子不跨回合，回合末把余骰打成持续物（支援/装备）常常是正收益。不分这个类就上检测器，会把正确打法误报成病，reflect 追噪声。

| 类 | 形态 | 为什么错 | 合法反例（不得计入） |
|---|---|---|---|
| A 时机浪费 | 卡面带**本回合内触发窗口**（「本回合内…」事件、需后续动作配合的牌），而剩余行动权已不可能触发它 | 价值恒零，且烧掉一张调和素材 | 打出时仍存在合法触发窗口（误判由 P0 的窗口判定负责排除） |
| B 素材浪费 | 打出/调掉的牌在**树自己的依赖集**内（锚点 requiredCardDefIds / comboLines），且当拍存在未满足的元素费需求 | 机会成本：下回合 combo 断链（审计实测：调和 10/10 弃 `hand[0]`，弃掉祭礼剑/交给我吧/冒险憧憬） | 依赖集外的富余牌、`then.discard` 已显式护牌 |
| C 位置浪费 | 支援区将满时打出低价值支援，挤占后续高价值支援的格子 | 支援格是稀缺资源（上限 4） | 格子无压力（打出后 ≤3） |

判据原则与 `noop-cast.ts` 的 999 哨兵同风格：**派生不出明确「本回合窗口」的卡一律归「不可判定」，宁缺勿滥**——检测器宁可漏报，不可把灰色样本报成病。

## 2. 为什么这不是「换形态」问题

时机失误在行为树、技能库、代码策略下同构——任何反应式载体都要回答「这张牌此刻打值不值」。真正缺的两块与载体无关：①把「晚打零收益」变成**引擎可机械判读的事实**；②在**决策发生的那个点**（兜底/回合结束选择函数）有资源感知的打分。后者正是 spend-planner 对同族问题（囤骰留到结束）的定性结论，本方案是它的对偶面与同套手法。

## 3. 方案总览

| 步 | 交付物 | 修哪一层 | 依赖 |
|---|---|---|---|
| P0 | `plan:late-play-stats` 只读检测器 CLI | 测量 | 无（先行，单独有价值） |
| P1 | spend-planner 价值函数两项扩展 | 决策点打分 | P0 读数坐实病灶位置 |
| P2 | `self.canActAgainThisTurn` 派生字段 + 提示词/lint 同步 | 表达层 | P0 坐实 A 类高发 |
| P3 | A 类布尔微搜索（SimAdapter） | 执行期验证 | P0 坐实且 P1 不足 |
| P4 | 读数进 reflect 证据包 + falsifiableClaim + ablate 护栏 | 闭环 | P0 |

**停止条件**：P0 若显示 late-play 率低于阈值（初定 <2%，评审拍板）或几乎全部集中于 fallback 点，则跳过 P2/P3，只做 P1 的最后一项。

## 4. P0：`plan:late-play-stats`（先行交付物）

### 4.1 形状

只读 run 目录、只写 `--out`，无 `--out` 打 stdout——形状照 `plan:noop-stats`（`noop-cast.ts` + `cli/noop-cast-io.ts` 的读目录范式直接复用）。

### 4.2 判据

对每个 `action_case == "playCard"` 的决策点 k（回合 r）：

- **窗口内触发数 W(k)**：扫 k 之后、回合 r 结束之前的事件流，统计以该打出物为源的效果触发/使用次数。数据源 = `game_state_log.json` 的 `log[k].e` 变异增量流——`opening-outcome.ts`（L0 读数器）是这条流的第一个消费者，其「维护运行表、初始状态预置」的口径先例照抄；本条要额外解决「效果源的归属」（按 entityId 还是 defId），见 §8 待澄清。
- **A 类判定**：卡面派生存在本回合触发窗口 ∧ W(k)=0 ∧ 打出时窗口已不可达（剩余行动权不含触发时机——由 fast/slow 性质、`opponent.declaredEnd`、余骰可达性合成，`canAfford.withinTunings` 是同风格先例）。
- **B 类判定**：打出牌的 defId ∈ 该树锚点依赖集 ∧ 当拍存在未付得起的元素费需求（阈值口径见 §8）。
- **C 类判定**：打出后支援区满 ∧ 本回合后续决策点有更高优先级支援未打出（优先级读规则链序）。
- **豁免**：无本回合窗口的持续物默认豁免；三类的并集才计入 late-play。

### 4.3 归因与输出

三视图：逐规则（trace 的 `ruleRef`，`chain-stats.ts` 的 per-rule 聚合先例）、逐 defId、逐卡组。核心读数 = **late-play 率**（分母 = playCard 决策点总数），与 noopShare 同列为一等过程读数——每批 n 在数百量级，比胜率稳一个数量级，可进 falsifiableClaim。产物 `late-play-report.json` + `report.md`。

### 4.4 口径纪律

本检测器不依赖计划记忆字段（`plan.flag.*` 等），故不受「静态回放恒 false ⇒ 匹配下界」口径影响（oracle-free-harness-metrics.md §10 先例）；归因只主张「该规则选中了这次打出」，不主张规则层面的因果。首批在已有 run 目录上回放，先回答三个问题：病有多普遍、集中在哪些规则/卡组、A/B/C 各占多少。

## 5. P1：spend-planner 价值函数扩展

> **2026-10-20 重定 scope**：A 类的判定信号源从「`triggerDerived` 派生 + 窗口合取」替换为引擎**决策时点**的 `actionInfo.willBeEffectless`（= `removeEntity(reason=eventCardPlayNoEffect)` 的枚举时刻形态），该字段**已过界**（`proto/action.proto` 的 `PlayCardAction.will_be_effectless = 4`，`packages/core/src/io.ts` 的 `exposeAction` 原样透传进 RPC action 条目）⇒ 不需要 PlanPlayerIO 内部 GameState 通道复算；P1 随之拆为 **P1-a**（规划器内两项，以该字段为输入）与 **P1-b**（决策位置拆分测量），**接管面扩不扩由 P1-b 数据定**；P1-b 已产出（`packages/gi-agent/output/plan-oneshot/late-play-channel-20261020/P1B-SITE-SPLIT.md`）：226 个可疑 playCard 点 **226/226 全部由规则匹配产生**、fallback 0 点、spend 接管 0 次（该批 spend-planner 未启用）⇒ 判据取 ①，P1-a 的「扩接管面」分支不启动，转 P2/P4。
> **2026-10-20 落地（P2/P4 本批）**：P1-a 的接管面不扩，改交付作者侧与闭环侧两件——fields-lint 第 ⑭ 类 `play-timing`（引擎判定的非持续物 × when 无时机感知原子）+ author 提示词一小段纪律（§6 的「字段给了 ≠ 会被用」教训条款：不新增字段，只校核既有字段用法）+ reflect 的 `# Late-play evidence` 证据段（读数内核抽成 `src/runtime/plan-oneshot/late-play.ts`，CLI 与证据段同一调用）；改动清单、检查结果、四族/前后读数对照与留待后续见 `packages/gi-agent/output/plan-oneshot/late-play-p2p4-20261020/P2-P4.md`。

在 `spend-planner.ts` 的选择函数加两项，不改 schema、不动提示词、不调 LLM：

- **本回合收益项**：候选 playCard 匹配到 A 类判定时该项为 0，使其自然排在 declareEnd / 合理调和之后；B/C 豁免条件满足时不罚（持续物照常可打）。
- **调和机会成本项**：spend-planner §2 坑 1 已把调和建模为「改变供给的动作」；同一装置给「烧掉最后手牌」定价——`hand.count` 低且存在未付得起的元素费需求时，弃牌/打出成本 > 0。

> **2026-11-09 落地（D2 本批）**：两项价值项已进 `spend-planner.ts`，权重是 `SpendConfig` 的三个新字段（缺省值写在同一接口的注释里）：`handFloor = 1`（只在「调和后手牌归零」= 烧掉最后一张时才计价；实测把地板设 2 会连「1 次调和解锁 1 点伤害技能」这种正收益场景一起否掉，属过度惩罚）、`tuningHandPenalty = 1`（机会成本的收益门槛增量，与 `minValueForOverride` 缺省 1 同尺度）、`latePlayPenalty = 1`（A 类本回合收益项的负值量）。**边界**：其一，A 类在本仓的主落点仍是 `§4.1` 的**硬排除**（`willBeEffectless` 的 playCard 在 Step 1 直接不进可付集），所以 `latePlayPenalty` 只在「operator 把 `minValueForOverride` 调到 0」这条唯一能让 0 值 playCard 胜出的路径上可观测——那时它把 0 值 playCard 记成 −1，让 `declareEnd`（0）与合理调和自然排在前面，即本节要求的排序语义；其二，规划器入参**没有卡牌类别**（持续物 vs 事件牌），因此「B/C 豁免（持续物照常可打）」用配置表达而不是让规划器猜：阈值 0 的臂若要让持续物照常可打，显式传 `latePlayPenalty: 0`；其三，机会成本的「未付得起的元素费需求」按「本拍存在未付得起的**正值**需求」实现（不区分费的类型，因为需求多重集已按元素/万能展开）。两项都只写诊断增量键 `diagnostics.latePlay`（全 0 时不落键 ⇒ 旧产物形状不变）。验证 = `spend-planner.test.ts` 57 例全绿（含 7 例新增：A 类在阈值 0 下的排序、豁免通道、缺省不入选；机会成本的地板边界、清不过门槛时改走 `end_unjustified`、关掉该项后同一调和重新值得、无未付需求时不计价）。

验收：同种子配对批下晚打零收益率下降、囤骰读数不回退；胜率读数只作背景，不进验收。

## 6. P2：`self.canActAgainThisTurn` 字段（条件启动）

派生定义：本拍之后我方是否仍有行动窗口（本拍 fast/slow 性质 × `opponent.declaredEnd` × 余骰可达性）。同步进 `field-reference.md` / `plan-schema-spec.md` 与 fields-lint。**教训条款**：「字段给了 ≠ 会被用」（时机三字段一轮零使用，`why-llm-plan` 实测），所以 P2 必须与 P4 的证据回注捆绑交付，不允许只上字段。

> **2026-11-09 落地（D1 本批）**：`self.canActAgainThisTurn` 已进 `fields.ts` 的静态字段白名单与求值分支，定义 = ¬`self.declaredEnd` ∧ ¬`opponent.declaredEnd` ∧ 骰池 ≥ 1；`field-reference.md` / `plan-schema-spec.md` 已同步；fields-lint 增 ③b 跨字段矛盾（同一条件组同时要求该字段为真与 `self.declaredEnd` / `opponent.declaredEnd` 为真、或 `dice.total == 0` ⇒ 条件组恒假，finding 级 warning；否定形态不做推断）。**与本节原定义的偏离**：fast/slow 是候选级属性（同一决策点的不同候选不同），一个静态布尔承载不了，故本字段只作「回合还开着吗」的下界，候选级时机仍归 fields-lint ⑭ `play-timing` 与 spend-planner 的收益项。验证 = `fields.test.ts` 5 例 + `fields-lint.test.ts` 4 例（`pnpm check` 覆盖类型面；本轮沙箱内 vitest 启动即挂起，行为断言另以 gnx 直跑同一组用例复核）。

## 7. P3：A 类布尔微搜索（条件启动）

对 A 类候选做 1-ply 验证：`SimAdapter.step`（`runtime/adapters/sim-adapter.ts`）模拟打出，检查触发条件在本回合剩余我方行动权下的可满足性。这是**布尔谓词不是估值**，因此绕开路线 A 撞死的叶值瓶颈（topQ 中位 0.5 的教训不适用于此处）；不调 ISMCTS、不接叶值。

## 8. P4：闭环

late-play 率进 reflect 证据包（engine-only 口径，与 thenMiss/coverage 同列配置）；允许对它写 falsifiableClaim；`plan:ablate` 的 coverage/fallback 混淆闸（5pp）照常被触发，防「修时机修坏覆盖」。

> **2026-10-20 落地（P2/P4 本批）**：证据包一段已接入（`# Late-play evidence`：逐规则 B₁/C₁/E/W_em=0 率 Top 10 + 合计行 + 口径警句 + `verdict`/`reason` 引用引导），`plan:ablate` 闸未改；**`falsifiableClaim` 语法本轮不扩展**（late-play 率的 claim 形态无机械判据前的锚，登记为留待后续）。读数、检查与「只作链路证明、不作强度结论」的边界见 `packages/gi-agent/output/plan-oneshot/late-play-p2p4-20261020/P2-P4.md`。

## 8.1 V4.0 r4 复核与新提案入口（2026-11-10）

后续 V4.0 r4 只读复核发现，portfolio 形态没有形成“检测 → 反思 → 采纳”的完整路径：`run-plan-reflect.ts` 在 portfolio 模式显式跳过 `# Late-play evidence`，`play-timing` 仍只作 advisory，1,880 个环内 battle 配置与 4,460 个 H 配置均未开启 spendGate/searchGate。实测 trace 中可见计划规则主动选择 `scoreBreakdown.score=0` 的尾盘料理，随后没有消费窗口；这不是执行器无候选时强制选择，而是现有采纳流程允许并保留了这类规则。

因此，本文已落地的字段与提示不能被读成“该问题在 portfolio 已解决”；P0 的 `latePlayRate=n/a` 也仍然成立，不能拿 `W_em=0` 或 `declared_value=0` 直接冒充全批零收益率。新提案把尾盘收益兑现、主动换人后的组合兑现、路线总收益比较合并为同一评估问题，给出只读实例报告、同状态多步反事实、portfolio 证据回注与采纳检查的候选顺序，并保留“持续投资与合理防守不得误报”的边界。详见 [决策收益评估与多步反事实改进方案](2026-11-10-decision-value-and-counterfactual-routes.md)；该文仅登记提案，未实施。

## 8.2 决策收益读数与采纳反馈的落地状态（2026-11-11）

提案的 A–D 已实现并跑过双模型 pilot：A 的五个读数（`generatedButUnusedDice` / `unconsumedBuff` / `unconsumedDefense` / `sequenceOutcome` / `routeOpportunity`）有 observed / not_observed / undecidable / missing 四态与逐实例归因，B 的同状态多步路线比较有引擎结算，C 把两段证据注入 portfolio 反思（逐层 general / `single:<label>`），D 把机械可证明的 `not_observed` 变成 draft/final 的阻断项、其余只作提示。两个开关默认 off 时 prompt 与反馈逐字节等于旧实现。

本文的两条旧结论因此需要按新读数读：portfolio 模式的 `# Late-play evidence` 仍被跳过（本次未改该段），尾盘消费的可判面改由 A 的 `generatedButUnusedDice` 承担，其比率分母是「动作区间内骰子净增 > 0 的 playCard 决策点」，覆盖率 40.3%–55.3%，不可与旧的 `latePlayRate` 混算；`unconsumedDefense` 在可判范围内没有 `not_observed`，但 ds-d7 / qw-d7 的可判分母为 0，仍是「没有可判定的实例」，不是零浪费。

pilot 的主比较（treatment vs control）因 treatment 臂 0/4 未封出定稿而不可估计；可报告的是现行反思相对共享 r0 的三格配对读数与七个臂-格的过程读数。产物与逐项缺失见 `packages/gi-agent/output/decision-value-counterfactual-20261110/` 的 `EXPERIMENT-REPORT.md`，仓库记录见 [决策收益反事实实验](../../implemented/testing/2026-11-10-decision-value-counterfactual-experiment.md)。

## 9. Alternatives considered

- **直接加提示词纪律**（写规则时必须考虑打出时机）：弃。提示词三路干预均未过预注册判据、边际≈0（decision-precision 记录），且时机字段已有而零使用——问题不在作者知不知道，而在没有读数兜底。
- **换策略载体**（行为树/技能库/代码策略）：弃。时机判断在同构载体上同样缺失；且载体准入判据是「修订能否被机械证伪」（LLMDeckKnowledge 判例），换载体不回答这个判据。
- **朴素判据「本回合未触发即错误」**：弃。把回合末打持续物的正确打法（骰子不跨回合）整体误报，见 §1 合法反例列。
- **直接复活路线 A 门控搜索**：弃。其瓶颈在叶值质量且终审已定格；此处布尔触发检查（P3）足够，不需要通用搜索。
- **reflect 自由文本提醒**：弃。回到 LLMDeckKnowledge 的不可证伪老路。

## 10. 评审决议（2026-10-20 拍板）

1. **A 类先做小规模可行性测试**：不直接建全量检测；先在少量既有 run 目录上量 `card-face-table.ts` triggerDerived 对事件牌「本回合窗口」的派生覆盖率与 W(k) 链路可行性，再定 A 类去留与阈值。
2. **W(k) 归属判定**：跟踪按**实例**（entityId），报告聚合按 **defId**。
3. **B 类阈值**：以锚点 `resourcePlan` 为准；无锚点的 run 记 n/a 并报覆盖率。
4. **告警阈值与胜率**：不预设数值；先产出 late-play 率统计与胜率读数，附逐局实例清单（run 目录/对局/决策点/牌/规则/类别/W(k)），由评审人复核具体对局记录后再定阈值。

## 11. 小规模实测结论与勘误处置（2026-10-20）

实测报告：`output/plan-oneshot/late-play-feasibility-20261020/REPORT.md`（脚本 `packages/gi-agent/scripts/analysis/late-play/feasibility.ts`，40 局 = round22-g53f 四个 anchor 臂）。**两处偏离待评审追认**：① 本仓 `output/plan-oneshot/` 无 run 数据，只读借用工作仓 `genius-invokation` 的归档（未跑新对局）；② 该批 run 带 `plan_eval.nn.json`，非严格 engine-only（读数不读 oracle 产物）。

**实测读数**：triggerDerived 覆盖 5/174 = 2.9%、可派生「本回合窗口」0/174（含义里没有时间维度）；W(k) 主链路不可用（归档产物变异流 5910 批全空；且 `log[k].e` 本就不含 `skillUsed`/`damage`——它们只在 ExposedMutation notify 流，从不写入文件）；B 类仅第一合取项可判（116/368 = 31.5%；第二合取项 `resourcePlan` 为中文散文 38/38）；C 类第一合取项 13/368 = 3.5%；late-play 率按原口径 = n/a（不拿 C 冒充）；胜率背景 22.5%（n=40，只作背景）。

**勘误处置**（报告 §h 六条全部接受）：

1. §4.2-A 的 triggerDerived 路线证伪——A 类派生位改为「待补 `duration`/`oneDuration` 族事实后重评」。
2. §4.2-W(k) 数据源证伪——W(k) 依赖新增 `skillUsed`/`damage` 归档通道（引擎 `skill_executor.ts` 的 `callerId` = 所属卡 id 归属口径现成，决议 2 不变）。（**2026-10-20 二次勘误**：本条「`log[k].e` 本就不含 skillUsed/damage」表述过强——实测新批含伤害/技能日志事件，见 §12。）
3. 决议 3 改写——`resourcePlan` 不可机读，B 类第二合取项候选改为「依赖集 × 结构化 `elementDemands` 块（新增锚点字段）」或「依赖集 × 当拍骰池可支付性」，待评审二选一。
4. 分母口径改为「可对齐的 playCard 决策点」并并列报原始条数（实测对齐率 88.2%，未对齐 18.0% 为既有管线对齐边界）。
5. §1-A 类定义与可用派生位不相交——A 类从 P0 移除（报告建议①），复活条件 = duration 派生位 + skillUsed 归档通道双落地。
6. §4.4 增产物完整性门槛（变异流非空、对齐率下限）作启动断言，防 0 伪装成健康。

**P0 剩余形态**：B（第一合取项）+ C（第一合取项）+ 既有 `plan:noop-stats` 三读数；P1–P4 维持不变。A 类处置与决议 3 改写待评审拍板后生效。

## 12. 新对局验证（2026-10-20，engine-only，本仓自跑 20 局）

数据：`packages/gi-agent/output/plan-oneshot/late-play-validation-20261020/`（双区/冒嘉两套锚点树镜像各 10 局，deepseek-flash 起草，零 oracle 产物；报告 = 同目录 `REPORT.md`，含全量 226 行逐局实例清单）。

- **变异流可用性 100%**（20/20 局、2569/2592 批、38541 条变异事件）——P0-1 写入端补采生效，「覆盖率 0」成为过去时。
- **§11-2 二次勘误**：`log[k].e` 含伤害/技能日志事件（phaseDamageLog 807 / roundSkillLog 547 / phaseReactionLog 85，`damageInfo.source` 带源实例与定义 id）；`skillUsed` 触发事件仍不写入文件。「e 里根本没有效果触发/使用事件」的表述废止。
- **旧归属链在真流上出伪读数**：`feasibility.ts` 的 `wMutation` Σ=105 ≡ 事件牌点数 105（事件牌 = 自身 removeEntity）——该归属链为空流降级路径所写，真流上标记禁用；新归属链须实例级、禁止定义级归属。
- **实例级补充读数（w-damage-leg）**：226/226 点认出打出物实例；以打出卡为源的伤害事件 0/226（807 条伤害源 = 角色 532 / 召唤物 274 / 状态 1）；快照差分与变异流 usage 双腿降级口径 Σ=0。剩余盲区 = 非伤害效果的触发事件 + 状态/召唤物触发技能的使用事件两条通道。
- A 可判定 0/226；B₁ 42/226 = 18.6%；C₁ 9/226 = 4.0%（支援牌内 12.2%）；late-play 并集 n/a（不拿 C 冒充）。
- **新机制读数候选**：`removeEntity(reason=eventCardPlayNoEffect)`（= `actionInfo.willBeEffectless`，引擎自述「打出无任何效果」），本轮 0 次匹配，收为 P0 机制子集读数。

**P0 修订**：① 归属链按真流实例级重写；② `eventCardPlayNoEffect` 收为机制子集读数；③ 两条缺失通道（非伤害触发事件、触发技能使用事件）列入基建清单；④ B 类依赖集 n<3 的锚点标 weak-anchor。

**验证阵容扩展（2026-10-21，engine-only，本仓自跑新增 20 局）**：在 v6.6.0 的双区/冒嘉之外新增两套 **v4.8.0** 卡组——火赛（迪希雅/夏沃蕾/赛诺，卡组码 `ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA`）与水早（重云/早柚/深渊使徒·激流，卡组码 `FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA`），各 10 局镜像自比（`seedBase=20261021`、`alternateFirstPlayer`、`emChannel` 开、`gameVersion=v4.8.0`，起草与对局同版本），与既有 20 局凑成四族对照；四族读数（B₁/C₁/E 计数与率、W_em 可判面、逐规则 Top、逐局实例清单、自检）见 `packages/gi-agent/output/plan-oneshot/late-play-4deck-20261020/FOUR-DECK.md`，检测器改为**按 run 的 `gv` 取数**（`scripts/analysis/late-play/feasibility.ts`；`site-split.ts` 无数据版本依赖、零改动），版本差与镜像自比均记作口径断点、不作强度结论。

## 13. P0 基建未完成项：两条缺失通道（P0 修订 ③）

P0 的全链路 W(k) 目前只能量到「以打出物实例（或其派生实例）为对象 / 为源、且已经写入文件的变异」。归属链改成实例级之后，剩下的盲区恰好是两条**通道**而不是两处判据，两条都记为 P0 基建的前置条目：

1. **非伤害效果的触发事件归档**。抽牌 / 产骰 / 充能 / 挂状态在变异流里只有**结果**（`moveEntity(reason=draw)`、`resetDice`、`createEntity`、`modifyEntityVar`），没有「某张卡的效果触发了」这一条原子事件；`pushPhaseDamageLog` 只覆盖伤害这一种效果，于是「以该卡为源的通用效果次数」无论怎么改判据都读不出来。A 类的「本回合触发数 W(k) > 0」在定义上需要这条通道，缺它时 W(k) 只能给出「场上留下痕迹的副作用」下界。 **落地状态（2026-10-20，engine-only）**：通道已落地为 `game_state_log.json` 的并列字段 `x` / 顶层 `xs`（`plan:batch` config `emChannel`，只读 tee 0 号侧 `PlayerIO.notify`），事件的 open/close（`handleEvent`）与非伤害效果的结果变异随批写入文件；但「以该卡为源的通用效果次数」只在效果自身带 `sourceId` 时可判 —— 本批事件牌 ΣW 由 0 抬到 22（全部为治疗事件，`damage` case 携 `healKind≠0` 且 `sourceId` = 打出卡实例），抽牌 / 产骰 / 充能 / 挂状态仍无源 id 可归属。读数、取舍与口径见 `packages/gi-agent/output/plan-oneshot/late-play-channel-20261020/CHANNEL.md`。
2. **状态 / 召唤物触发技能的使用事件（`skillUsed` 类）归档**。`pushRoundSkillLog` 只在 `skill_executor.finalizeSkill` 的主动性**角色**技能分支写入（携带 `caller` 角色 + `skillId`），被状态 / 召唤物触发的技能不写，而这正是决议 2「以打出物为源的效果使用次数」最直接的那一半。 **落地状态（2026-10-20，engine-only）**：`skillUsed` 随同一通道写入文件并按 `callerId` 实例归属（附属触发时 = 所属卡实例），20 局读到 57 条匹配到 owned 实例（support 44 / equipment 13、事件牌 0）——事件牌为 0 是引擎结构（`skill_executor.ts` 对 `skillType=playCard` 不发射 `skillUsed`），见同目录 `CHANNEL.md` §3。

两条通道的**归属口径都是现成**的，缺的只是写入文件：引擎 `skill_executor.ts:163-164` 已经把「附属状态触发技能」的 `callerId` 归到其所属卡牌（`callerArea.cardId`），同一条 `skillUsed` 还带 `callerDefinitionId` 与 `skillType=TRIGGERED_FROM_ITS_ATTACHMENT`，是**实例级**归属（`callerId` = 卡实例 id，与 P0 归属链认实例的口径同源），但该 `ExposedMutation` 从不进归档产物；非伤害效果一侧则需新增一条与 `pushPhaseDamageLog` 同族的「效果触发」记录（源 = 卡的 `entityId`，同样禁止按 defId 归属）。

现有 trace 侧的 `infoFlow` 折叠**不能替代**这两条：它只有 `create` / `remove` / `move` / `var` 四类（`plan-player-io.ts` 的白名单折叠，溢出另有 `more` 标记），描述的是「状态怎么变」，没有「谁触发了几次效果」这一维；两者合起来才够 P0 全链路。

> **2026-11-09 通道验证（D4 本批）**：两条通道的**读数侧**已用真实变异批fixture 钉住，不再是「文档自述已落地」：`late-play.ts` 导出纯函数 `emChannelLegOf`（生产调用点唯一），`late-play.test.ts` 用 `{ mutation: { $case, value } }` 形态的批序列覆盖——通道②`skillUsed` 按 `callerId` 归到卡实例（附属触发即所属卡）、通道①治疗（`damage` 且 `healKind ≠ 0`）、挂状态（`modifyEntityVar`）、挂附属（`createAttachment`）各自按 `sourceId` / `entityId` / `masterCardId` 归属；`handleEvent` 只进窗口可观测面不归属（无源 id）；认出卡实例自身的 `moveEntity`/`removeEntity` 计 `identificationEms` 不冒充效果；窗口外（打出之前、回合结束后）批次不计；`available = false` 时全 0 且标「不可用」。段级互补断言在 `cli/late-play-section.test.ts`：通道在场 ⇒ 表头与表行出真分数（`W_em=0 2/3 (66.7%)`、`| global:1 | 3 | …`），`gamesWithChannel = 0` ⇒ 表头 `W_em=0 n/a (no EM channel)` 且表行 `n/a`（不用 0 冒充命中）。合计 23 例（新增 10：8 例归属内核 + 2 例段级互补），零对局。

依赖顺序：第 1 条是 A 类判据复活的前置（决议 1 的可行性测试已给出 `triggerDerived` 无时间维度的负结果，A 类从 P0 移除）；第 2 条是决议 2 的实现面。两条都不改变现有读数：20 局 807 条伤害事件的源类型只有角色 532 / 召唤物 274 / 状态 1，以打出卡实例为源 0 条，非伤害效果与触发技能这两侧全部落在上述盲区里。

## 14. 效果验证（四族 × 三代 reflect，2026-10-22）

效果验证已执行，结论是**没有代际改善**：四族（双区/冒嘉 v6.6.0、火赛/水早 v4.8.0）各从 r0 连跑三代 `plan:reflect --evidence engine-only --patch --turns 2 --strength-gate on` + 同 seedBase 镜像 10 局 + 检测器，主读数 `W_em=0` 率合计 61.4% → 63.2% → 63.3% → 65.5%（r0→r3 +4.1pp，0/4 族单调下降），附属读数「可疑点率」合计 29.0% → 25.9%（−3.1pp，在 1 SE 内）；12 次代际转换的强度闸为 1 `adopt` / 1 `reject` / 10 `inconclusive`（放行 10/12、阻止 2/12），且闸的 `adopt` 与过程读数最优点并不同向。机械链路侧全绿：planId 链 r0→r3 四族全可溯、16 组读数对账逐项相等、`site-split` 16 次 17/17 自检通过、LLM 24 次（预算 ≤40）。读数、口径断点与判读边界（过程读数不作强度结论、镜像自比、跨版本断点、n=10 的 15pp 噪声）见 `packages/gi-agent/output/plan-oneshot/late-play-effect-20261020/EFFECT.md`。

## 15. 起草侧 A/B：r0 vs 出生带闸的 r0′（2026-10-22）

起草侧 A/B 已执行（四族各镜像 10 局 + 检测器，r0 复用 `SUMMARY.json` 的 `gen=0`、r0′ 为新起草树且 pin 同一 `seedBase`/`emChannel`/版本；LLM 14 次，仅 `plan:author --anchor`），结论是**干预在配置层面就没生效**：机制端点（事件牌规则的时机闸比例）从 r0 的 10/19 = 52.6% 只抬到 r0′ 的 17/26 = 65.4%，远低于预注册的 ≥90% ⇒ 按预注册判读「干预本身失效」，且带闸规则绝对数 10→17 而**无闸规则绝对数 9→9 不变**（新增规则全带闸、已写出的无闸规则没被清理，⑭ 的 finding 只在末轮出现、`--repair 1` 已无下一次尝试）；主端点因此**无方向性差异**——`W_em=0` 率合计 61.4%→60.9%（−0.6pp，两臂差 1 SE = 2.8pp），可疑点率 29.0%→23.1%（−5.9pp，1 SE = 3.7pp，未过 2 SE），且逐族大幅摆动由 B₁ 依赖集跨臂不同（n=4/1·weak/5/3 vs 1·weak/5/6/4）造成而非打法改善；读数、口径断点与「一次性重采样」声明见 `packages/gi-agent/output/plan-oneshot/late-play-ab-author-20261020/AB-AUTHOR.md`。
