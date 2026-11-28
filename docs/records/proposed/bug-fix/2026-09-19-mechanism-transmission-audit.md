# Agent Note: 全机制传递审计：data DSL → plan-oneshot LLM 可见面

Status: proposed —— 提案（待评审/挂起/未实施）；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

- 日期：2026-09-19
- 范围：`packages/data/src` 全仓 DSL 动词（~200 种、含 old_versions）× plan-oneshot 三面（author 起草 / fields 规则可写 / digest·trace 证据归因）
- 方法：机械动词清单（grep 频率统计）→ 四族并行只读审计（手牌/牌库、骰子/能量/夜魂、战斗数值/状态/控制、实体生命周期/事件/扩展），全部结论带文件:行号
- 前序工作：费用修正传递链路（2026-09-19 同日改造，P0–P4 已交付）；抽牌/检索专项报告（同日）

## 0. 一句话总结

**引擎侧几乎全部暴露（骰子/能量/实体变量/护盾/tags/is_fast/preview aura 都在 RPC 里），断点高度集中在 harness 消费层——四个"数据已到手却被丢弃"的信道 + 一个"扫描集太窄"的起草标记面。** 修复绝大多数不需要动 `@gi-tcg/core`。

## 1. 统一根因（跨四族反复出现）

| # | 根因 | 位置 | 波及面 |
|---|---|---|---|
| R-A | `PlanPlayerIO.notify` 只读 `notification.state`，整包丢弃 `notification.mutation`（含 `moveEntity.reason: DRAW/STEAL/SWAP/UNDRAW`、`removeEntity.reason` 全套因果） | `plan-player-io.ts:257-277` ← `core/game.ts:361-376` 每拍送达 | 手牌流转全族、dispose 归因、触发链归因 |
| R-B | digest 渲染层剪裁：`entityList` 只印名字（丢 `variableName/variableValue/shield/hasUsagePerRound`）；角色附着实体（`character[].entity`）整类不渲染；无 pile；aura 只印对手出战位 | `cli/evidence-extract.ts:109-118,172-180,221-259` | 夜魂/usage/材料/护盾/控制/准备中/变身/装备 |
| R-C | fields 白名单零实体数值比较，未知字段被 validate **硬拒收**（`validate.ts:142`） | `fields.ts:141-199,220-233` | "蒂玛乌斯有材料时"类规则写不出；夜魂值/maxHealth/adventure exp 全部不可读 |
| R-D | 非 action 决策点三处渲染面一刀切过滤（`method !== "action"`），`formatChosen` 压成裸 actionCase | `evidence-extract.ts:487,278-283`；`modules.ts:453,512,600,699` | selectCard/switchHands（**≥23 个 first_candidate 决策点**）；且 `chooseCard` 恒 `fallbackUsed:true` 结构性污染 coverage/fallback 读数（reflect 当作 ground truth） |
| R-E | author 标记扫描集（card-face-table）只有 费用/HP/伤害/治疗/召唤物/能量/tags/costMods；骰子/护盾/增伤幅度/控制/draw/tutor 全无 | `card-face-table.ts:27-28,62-76`；`deck-detail.ts:236-277` | 起草期 LLM 只能靠中文散文推断 |
| R-F | preview 丢弃非伤害 mutation（`apply_aura`、`old_aura/new_aura`、`damage_type`） | `action-match.ts:77-91` 只取 `{value,targetId,causeDefeated,reactionType}` | changeDamageType/附着类表达力 |
| R-G | 引擎需要 proto/core 改动的真正未实现项（少数）：`skipNextTurn`、extension 状态不在 Pb State；`mutateExtensionState` 在暴露流被 `return null`；canCharged/canPlunging 无 proto 字段 | `io.ts:239,250-266`；`proto/state.proto` | continueNextTurn / extension 三面全断；重击/下落变体运行时闸 |

## 2. 全机制传递矩阵（族 × 三面，✓=正常 / ◐=部分 / ✗=缺失）

| 机制族 | author 标记 | fields 可写 | digest/trace 证据 | 判定要点 |
|---|---|---|---|---|
| 费用修正（已改造） | ✓ | ✓ | ✓ | 本轮参照实现 |
| 伤害/治疗字面量、能量（技能级）、召唤物归属 | ✓ | ✓ | ✓ | 既有标记面 |
| **抽牌/检索（draw/tutor）** | ✗ 无标记 | ◐ 钉不到卡归 availability 良性 | ✗ 无 pile、无抽取因果 | digest 无 `pile N`、chosen 无抽取标注 |
| **偷牌/换牌/弃牌**（steal/swap/dispose/disposeMaxCost） | ✗ | ◐ 事后可查 defId | ✗ 数量可见、身份/因果不可见 | 根因 R-A；swap 后 handMods 混入外来卡名 |
| **造牌入手**（createHandCard） | ✗ 生成卡段无 defId | ✓ `hand.hasCard` 可用 | ◐ hand N+1 | 满 10 张静默失效无痕迹 |
| **selectCard 系**（selectAndCreateHandCard/selectAndPlay/selectAndSummon/adventure） | ✗ 候选池黑箱 | ✗ schema 无 selectCard | ✗ 三处过滤 + first_candidate 硬编码 | **≥23 个决策点**；selectAndPlay 打出的卡永不匹配 plan 规则；污染读数（R-D） |
| **mulligan/switchCards** | ◐ opening 规则 | ✗ | ✗ 全过滤；且**中层 331804 静默复用起手规则** | 跨面副作用 |
| **塞牌回库**（createPileCards/undrawCards） | ✗ | ✗ 无 pile 字段 | ✗ | 仅 opp 侧经超几何分母间接 |
| **骰子系**（generateDice/convertDice/absorbDice） | ✗ deck-detail 零 "dice" | ◐ 当前池计数完备 | ◐ 骰色摘要精确（一步滞后） | 起草期全靠散文 |
| **fixDice 定骰** | ✗ | ✗ 无"下回合定骰" | ✗ 瞬态不持久 | 但静态可扫，修复便宜 |
| **rerollDice** | — | — | ◐ chosen 无保留集；reflect 不收 opening 决策 | 低优先 |
| **能量系**（gainEnergy/loseEnergy） | ◐ 技能行 ✓ 卡牌行 ✗ | ✓ | ◐ E 值双侧可见、无因果标签 | moveEnergy 无动词（lose+gain 组合） |
| **specialEnergy** | ✓ 角色行 | ✓（含义混淆但数值正确） | ◐ digest 不标名（玛薇卡 E2/3 实为战意） | 差距最小 |
| **夜魂全族**（nightsoulsBlessing/gain/consume/technique） | ✗ | ✗ 只 hasStatus 布尔且 defId 不可得 | ✗ 角色附着整类不渲染 | **引擎已暴露（variableName:"nightsoul" 双方公开）= 纯渲染层的缺失，修复最便宜** |
| **护盾**（shield） | ✗ | ✓ 唯一可读实体数值 | ◐ 名字 only、角色附着护盾连名字都无 | threat.lethal 已含护盾（亮点） |
| **增伤/减伤幅度**（increaseDamage/decreaseDamage） | ✗ 表内标 dynamic 跳过 | ◐ 宿主存在性；combatStatus 无谓词 | ✗ 幅度三面皆无 | ★**threat 上界不计可见增伤源 = 未声明的低估方向**（与已声明的下偏不同源） |
| **changeDamageType** | ✗ | ✗ | ✗ | 修复依赖 R-F（preview 留 damageType） |
| **控制状态**（冻结 106/石化 116033/水泡 122052） | ✗ | ◐ hasStatus 需 defId（无处可得） | ✗ 被控角色与正常角色 digest 无差别 | DISABLED 与缺骰同桶归 availability："定义上对、诊断上无用" |
| **prepare/prepared 准备技** | ◐ deck-detail 有、agentic 模块反而删掉（两面对不上） | ◐ | ✗ **决策点不存在**（直接 executeSkill 不发 rpc） | 对手准备技无法预警；最深断点之一 |
| **adventure 探险**（exp 进度） | ✗ | ✗ | ✗ first_candidate + exp 不可读 | 纳塔机制盲区 |
| **transformDefinition 变形** | ✗ 变体 defId 不出现 | ✓ fields 按当前 defId 求值（无坑） | ◐ 支援侧可见、手牌侧不可 | 坑在 author 面 |
| **setFastAction / is_fast** | ◐ 卡牌有 fast 标、技能行无 | ✗ | ✗ 全链零读取（引擎 `io.ts:656` 已暴露） | 115051 类条件性快速行动完全看不出 |
| **重击/下落变体**（charged/plunging） | ✗ | ✗ proto 无字段 | ✗ | preview 结算已含（唯一补偿）；运行时闸需 core 改 proto（最贵） |
| **aura 元素附着** | — | ✓ 双方可读 | ◐ 只印对手出战位 | digest 己方出战位补一行即修 |
| **increaseMaxHealth** | ✗ | ✗ maxHealth 非合法字段 | ◐ 出战位可见 | fields 一行级修复 |
| **immune / noDefaultDispose** | ✗ | ◐ | ✗ | threat 高估方向已声明（减伤不计） |
| **technique 特技** | ◐ 散文带 id | ◐ skill_type 无 technique 词 | ◐ 装备不入 digest | 技能行不给 #id |
| **实体变量链**（usage/duration/material/层数） | ◐ 4 个静态初值标记 | ✗ 硬拒收 | ✗ 名字 only | **四环断两环**；蒂玛乌斯"2 个材料"完全不出现 |
| **dispose 系归因**（onDispose/doSameWhenDisposed） | 散文 | ✗ | ✗ 弃置=无中生有 | 根因 R-A |
| **自定义事件/监听**（emitCustomEvent/listenToAll/onArbitraryEvent/mutateWhen） | 散文 | ✗ | ✗ 触发链零归因 | 事件名/监听者身份只在 core detail log |
| **continueNextTurn** | ✗ | ✗ | ✗ **skipNextTurn 两次被删**（不在 Pb State + exposeMutation 丢） | 需 core/proto 改 |
| **extension 扩展状态**（11 定义/9 文件） | ✗ | ✗ | ✗ proto 无字段 | 卡作者手工镜像是唯一代理；最贵档 |
| **跨回合历史读数** | — | ✗ 只回合内窗 + plan 旗标 | — | "上回合发生了什么"写不出 |
| combatFood / endPhaseDamage / conflictWith / switchActive(强制) / attachCostReduction / addCost / 调和 | ✓ | ✓ | ✓ | 正常 |

## 3. 附带发现：引擎/data 侧问题（不在 harness 范围，单独记录）

1. **`stealHandCard` 溢出闸死分支（core bug）**：`builder/context/skill.ts:1852-1860` 判/删的是**被偷者**的手牌，绕过 `insertHandCard` 的 10 张上限 ⇒ 行窃方可超上限（静态阅读结论，未跑运行时验证）。
2. **欧洛伦 1416 夜魂机制整体失效（data bug）**：`characters/electro/ororon.ts:143-149` 缺 `.associateNightsoul`，其 `gainNightsoul` 被 `context/skill.ts:1996-1998` 静默 `continue` 吞掉；其余 10 个夜魂角色都有该调用。
3. **`io.ts:319-321` hide 规则与信息模型反向**：行窃者在自己这侧看不到偷到哪张，被偷者反而看得到（己方手牌身份应走 state 快照取）。

## 4. 合并修复路线图（四族建议去重归并，按性价比）

### P0 —— 纯 harness 接入，一处改动覆盖多族（最高性价比）

1. **digest 实体渲染升级**（`evidence-extract.ts` 一处函数 + 接口）：`entityList` 带 `variableName=variableValue`/`shield`/`hasUsagePerRound`；角色行补附着实体摘要（`[FROZEN]`（tags 位）、`+shieldN`、装备/状态名）；aura 补己方出战位；行尾 `pile N`。**一次解决**：夜魂/usage/材料/护盾/控制/准备中/变身/装备/specialEnergy 标签/aura 对称/抽牌 pile，共 10+ 项。零引擎改动、无数据逐字节退化。
2. **card-face-table 扫描集扩展 + deck-detail 标记**：增扫 `drawCards`（含 withTag）/`createHandCard`/`generateDice/convertDice/absorbDice/fixDice`/`gainEnergy/loseEnergy`/`increaseDamage(N)/decreaseDamage(N)/shield(N)`/`transforms to`；实体段与生成卡段**带 defId**（解开 hasStatus/summons.has 的实践可用性）；角色行 `associatedNightsoulsBlessing` 标记。复用 `costModsOfBlock` 既有模式。
3. **fields 实体变量比较 + 补齐小字段**：`(self|opponent).(summons|supports|characters).<defId>.var.<name>` 形态 + `maxHealth` + `combatStatus.has.<defId>` + `nightsoul` 快捷域；同步 validate 白名单与 field-reference 文档。

### P1 —— 决策点与读数修复

4. **selectCard/switchHands 接进 LLM 面**：`formatChosen` 两个 case；fullDigest 放宽（最小条件：保留 `fallbackPolicy==="first_candidate"` 行）；**`chooseCard` 从 fallback 统计剔除 + reflect 附 perMethod**（修 R-D 的读数污染——reflect 的"权威读数"当前系统性偏移）。
5. **preview 保留 damageType/apply_aura + chosen 落 previewDamageType**；`classifyThenMissKind` 增 `disabled` 类（同类候选全 DISABLED）把"被控"从良性 availability 分离。
6. **threat 增伤源上界修正**：复用 `visibleDeductAdjust` 的 `visibleBoardEntities` 模式，c1 证据表补 increaseDamage 幅度后每源修正；消除未声明的低估方向。

### P2 —— 归因链（中等改动）

7. **mutation 流折叠归因行（离线优先）**：读 `game_state_log.json` 的 `e`，按 action 区间折叠 `between: -support[Timaeus](cardDisposed) | var Jeht.experience 0→2`，附到 digest 行；或在 notify 接住 `notification.mutation` 落 `infoFlow` trace 键。覆盖 steal/swap/dispose/draw/undraw/触发链归因。
8. **mulligan 规则加 when + 中层 switchCards 与起手规则隔离**（修静默复用）。
9. **adventure/selectCard 决策接入规则求值**（替代 first_candidate 硬编码）。

### P3 —— 需 core/proto 改动（最贵，单独立项）

10. `skipNextTurn` 进 Pb State + fields（continueNextTurn 三面全断的根治）。
11. extension 状态暴露（或先走 deck-detail "关联 extension、不可观测、勿写条件" 纪律标记的便宜方案）。
12. canCharged/canPlunging 进 state proto（重击/下落运行时闸）。
13. `mutateExtensionState` 在 `exposeMutation` 放开（1 行，随 P3-11 一起）。

### 不建议做

- extension 状态塞进 Pb `State`（改 proto+core+客户端，收益/成本比最低）；
- emitCustomEvent 事件名/监听者身份可见（只能在 core detail log 层做，独立议题）。

## 5. 与费用修正链路的对照

费用修正改造（同日 P0–P4）证明的模式在本审计中全部成立：**引擎→RPC 几乎不缺数据；缺失集中在「消费端三面」（author 标记扫描集 / fields 白名单 / digest 渲染）**。P0 三条修复的架构与费用链改造完全同构（card-face 扫描扩集 + fields 白名单扩展 + digest 渲染增量可选），可直接复用其测试约定（逐字节退化、sha 参照值一次重钉、metrics 文档同步）。
