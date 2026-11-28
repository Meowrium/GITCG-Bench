# 归因管线：引擎、日志与基础设施

> 口径契约（L4）：本文件是「归因管线的引擎修复/日志序列化/版本与适配器」术语与口径定义的唯一家；入口与索引见 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`。
> 「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用。

- **winner 判定（`winner !== null`）** — 胜负判定须用 `winner !== null`（game.ts:488），`if (winner && ...)` 会把 side1 的 IO 判负吞成 `winner=null`；IO 判负也记 winner ⇒ `draws=0` 不足以排除 IO 判负。来源：fix §Bug1；todo W0；W0 §1；CUTOFF L12。
- **变异队列追加（`resetState` 不得覆盖）** — `StateMutator.resetState()` 必须 push 追加 `_mutationsToBePause`（mutator.ts:297），覆盖式重置会让上次 pause 以来累积的变异从 `log[k].e` 永久消失（唯一调用点 `skill_executor.ts:179` 内联技能）。来源：fix §Bug2；todo W0；W0 §1；CUTOFF L13。
- **SimAdapter 下标映射（valid→full）** — 引擎把 `chosenActionIndex` 索引进完整 slate（含 NO_DICE/NO_ENERGY 无效项），调用方拿的是 `sim.legalActions()` 的 VALID 子集下标；`SimAdapter.step` 内部做 valid→full 映射（sim-adapter.ts:78），越过映射传子集下标会执行另一个动作（无效 ⇒ IO 判负；恰好有效 ⇒ 静默错动作）。来源：fix §Bug3；eff L65；todo W0；CUTOFF L14。
- **VALID 子集下标 → 完整 slate 下标错位** — 无效项在完整 slate 中前置时 `valid[i]` 对应 `full[i+k]`；无错位的安全条件 = 完整 slate 与 valid 子集相同（骰子/能量宽裕时成立）。来源：CUTOFF L16-19；fix L135/L152。
- **三处下标消费方（bounded-searcher / branch-eval / combat-windows）** — 三者都是「valid 子集下标 → sim.step」消费方（bounded-searcher 6 处、`run-branch-eval.ts` 246/280、`replay-alignment.ts` 412）；历史 benchmark/分支评估/搜索读数跨断点不可直接比较。来源：fix §Bug3 表；W0 §7/§8；CUTOFF L25-27。
- **变异流（mutation stream，`log[k].e`）/ 状态快照（`log[k].s`）** — 日志中的变异条目序列与反序列化状态；变异流跨断点不可比（旧数据缺约一半低层变异：mutateExtensionState/setPlayerFlag/resetDice/moveEntity/clearPhaseLogs 等）；状态快照跨断点逐字节相同。来源：W0 §4.4；CUTOFF L30-31；fix L91。
- **entry（决策点条目）/ canResume / `resume_constructible`** — `game_state_log.json` 中的条目，归因读数以 entry 编号定位（如 entry#22）；canResume 条目可直接 `new Game(state)` 续打。来源：W0 §4.4a/§6；eff L25；W1 §1.1。
- **IO 判负 / 真实击倒** — 由 `GiTcgIoError` / 非法动作触发的败局（非真实击倒）；真实击倒 = 终局角色全部 HP=0，用于排除 IO 判负。来源：W0 §7；fix L47。
- **bounded-searcher / `searchOptions`** — 带搜索的对战执行器（`runtime/search/bounded-searcher.ts`）；配置项 `enabled/maxDepth/beamWidth/topK/minCandidateCount/maxOpponentDepth/crossRoundSearch`。来源：W0 §7；CUTOFF L27。
- **dist 新鲜度核验 / dist 走法（禁 `NODE_ENV=development`）** — 改动 `packages/core` 后必须重建 `dist`；CLI 一律走 dist、不带 `NODE_ENV=development`（core 源码路径在 Node 26+tsx 下有 `__name` 报错）。来源：W0 §1/L6；todo 执行提示。
- **日志验证器（`run-validate-test-games.ts`）/ 幂等判据** — 判据 round-trip ok + `v===0.20.5` + `r&action>=20`；生成器以 `game_state_log.json` + `meta.json` 两文件判断是否跳过。来源：W0 §4.1/§4.3。
- **CORE_VERSION vs 数据版本（`v` 字段）** — 日志顶层 `v` 是 CORE_VERSION（0.20.5）不是数据版本（v6.6.0），下游版本钉扎须区分（已写进生成器 meta）。来源：eff L73；todo 执行提示。
- **种子注入 / 种子 0 是 LCG 吸收态** — 种子注入走 `iterators.random` 浅拷贝；种子 0 是 LCG 吸收态，不可用（已排除）。来源：eff L25。
- **已知限制 A（序列化丢 class 实例）** — `log.ts` 的 `serializeImpl` 对非 plain object 返回 null ⇒ `DamageInfo.source/via/damageType/fromReaction` 在日志中不可读，来源归因靠旁证链（phaseDamageLog 长度差分 + pushRoundSkillLog 同侧性）；已由注册表+白名单覆盖闭合。来源：fix 附 A；eff L45；todo W4.2。
- **已知限制 B（收官斩杀无 skillId）** — `finalizeSkill` 在 `ended()` 检查之后才 `pushRoundSkillLog` ⇒ 最后一击无技能归属；消费侧按 `changePhase → gameEnd` 帧边界豁免，豁免后 other 桶为 0。来源：fix 附 B；eff L46；W0 §5；todo W4.3。
- **施加方 fallback 告警 / `resolveDamageLogOwners` / 告警数虚增（telemetry inflation）** — `event-attribution.ts:322` 无法差分时退化为「伤害打对方」先验的告警；`clearPhaseLogs` 相位边界变异会使整 entry 差分被放弃 ⇒ 告警数上升但聚合归属不变（告警数虚增）；把 warning 数当质量指标前须先做 `clearPhaseLogs` 分段改进（重新起算 `pushPhaseDamageLog` 增量）。来源：W0 §5/§9-4。
- **快照对账 + 差额补录** — L0 的兜底闭合手段：归因伤害 = 快照 HP 损失；补记得回数量、补不回来源 defId；变异队列修复后自然退化为 no-op。来源：fix L96/L115；eff L26/L44。
- **wall / CPU 口径（`elapsed_ms` / `cpu_ms`）/ 独占机器口径** — 跨环境比较优先 CPU 口径；wall 受同机并发影响（多进程并行时单点耗时显著上涨）。来源：W1 §7.4。
- **备份先行** — `output/` 在 `.gitignore` 中 ⇒ 删除不可恢复，动产物区前先建备份。来源：W0 §4.1。
- **`game_state_log.json` / `deserializeGameStateLog` / `meta.json` / 遍历过滤** — 测试对局的两文件产物；`entry.s` 是 store 引用需 `deserializeGameStateLog` 解析；meta.json 记 winner 与版本钉扎；`game-NNNN` 与兄弟产物（`probe-source-game/` 等）混居，遍历按 `game-\d+` 正则过滤。来源：WDR §1.1；todo 执行提示；W1 §5.2。
