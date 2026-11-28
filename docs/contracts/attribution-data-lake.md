# 归因管线：数据、采样与技术债

> 口径契约（L4）：本文件是「归因管线的 credit 权重/落库布局/backfill/数据湖设施」术语与口径定义的唯一家；入口与索引见 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`。
> 「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用。

### 5.1 credit 权重与公式

- **credit decay / credit（`computeCreditDecay`）** — self-play 样本的指数衰减重要性权重：per-game 行动序数 ordinal → `computeCreditDecay(ordinal, totalActions)`，权重区间 0.2–1.5。来源：todo W4.1；W4A §1/§4.2。
- **weight（`samples.weight` 列）/ `WEIGHT_FORMULA`（公式镜像 / 公式同源）** — 落库训练权重 `weight = clamp(credit × r1Penalty × roleFactor, 0.2, 1.5)`（r1Penalty：round==1 ? 0.6 : 1.0；roleFactor：win ? 1.0 : 0.8）；训练侧只读 weight；权重重建器内镜像公式常量、credit 直接 import 不重写，由单测用真实 `buildSampleRecords` 输出逐值反查钉住。来源：W4A §1/§4.2；W4B §1.1。
- **clamp（区间夹取 [0.2, 1.5]）** — 判读注意：clamp 下界会使权重堆积在 0.2 处（勿把「恰好 0.2」读作真实相等）。来源：W4A §1；W4B §4.1/§4.3。
- **旧闭式解（old buggy formula）/ 六驻点 / `OLD-FORMULA SIGNATURE`** — 修复前的闭式权重把 `turn` 误当距终局，只是 `(side, round==1, isWinner)` 三元函数，全表只可能出现 6 个离散值（`0.2 / 0.223 / 0.8 / 1 / 0.48 / 0.6`）；探针签名读数 = 整局/逐行匹配旧公式的比例（用于判定某库是否旧口径）。来源：W4A §1/§4.3/§5；W4B §4.1/§4.3。
- **权重指纹 / 权重直方图 / 连续谱 vs 离散驻点** — 判定某库是否旧口径的读数：旧口径同局同侧去重值只有个位数（旧闭式解整库仅 6 个离散值），新口径把权重摊成「距终局越近越重」的连续谱（同局同侧去重值数十个）。来源：W4A §1/§6；W4B §0/§4.3。
- **侧别偏置（side bias）** — side0 与 side1 权重均值之差；「侧别偏置 > 0.15 的局数」是病灶局判据。来源：W4B §0/§4.3。
- **`ordinal`（行动序数）** — 局内 per-game 行动序数（0-based），credit decay 的正确时间轴；前向修复提案 `ALTER TABLE samples ADD COLUMN ordinal INTEGER`（默认 NULL 兼容旧库），尚未实施。来源：W4A 头部/§4.2/§8；W4B §7。

### 5.2 落库布局与交错序重建

- **`SampleRecord` / `buildSampleRecords` / `insertBatch`** — data-lake 行记录类型与 collector 产出/落库函数；产出顺序「先整块 side 0、再整块 side 1」⇒ `(gameId, rowid)` 推不出 ordinal。来源：W4A §0/§2/§8。
- **side-blocked layout（块状落库布局）/ interleaved** — 同一 gameId 内分玩家排序恒为「side 0 全部 → side 1 全部」，故行序 ≠ 真实交错序（interleaved）。来源：W4A §2；W4B §4.1。
- **分玩家排序（`samples.id` AUTOINCREMENT）/ `created_at`** — 局内连续 id 区间；照 rowid 赋 0..n−1 会得到系统性错误 ordinal（错位可达数十）；`created_at` 为秒级时间戳，同样提供不了局内次序。来源：W4A §2；W4B §1.1/§2.2。
- **`turn` 列 = `state.currentTurn` = 侧别** — 与 `player` 冗余，只记 ∈{0,1} 的侧别，提供不了局内次序。来源：W4A §1/§2；spec §八 L245。
- **`state_observation`（StateObservation）/ `selected_action_index`** — 落库局面观测 JSON 列，承载交错重建全部燃料（`is_fast`、`meta.opponent_declared_end`、`is_first_player`）；`selected_action_index` 指向 `candidate_actions` 的下标。来源：W4A §0/§3；W4B §2.1/§4.1。
- **快/慢行动位（`candidate_actions[selected_action_index].is_fast` / `actionInfo.fast`）** — 每行「快/慢行动」布尔位（引擎 `actionInfo.fast` 经 state-exporter 落库），是交错重建的硬燃料。来源：W4A §0/§3/§10。
- **快速行动不改变行动权 / 战斗行动改变行动权（`switchTurn()`）/ 引擎改变行动权的规则** — 引擎 `if (!actionInfo.fast) switchTurn()`（game.ts:900-903）⇒ 快行动后行动方继续；换手的最小调用单位被慢行动、`skipNextTurn`、`findReplaceAction` 三条路径调用；actionPhase 三条规则：①非快行动换手；②轮到方已 `declaredEnd` / `skipNextTurn` 直接换手**不产生样本**；③回合结束时 `currentTurn` 落在先宣布结束的一方（先结束者下回合先手）。来源：W4A §0/§3/§7。
- **`meta.opponent_declared_end`（首要判据）/ `is_first_player`（辅助判据，硬）/ 参考判据「对手未行动」** — 首要判据 = 该行「此刻对手是否已宣布结束」的落库事实，机械推出候选交错并逐行比对（唯一零失配者胜出）；辅助判据 = StateObservation schema ≥3 落的 R1 起始方字段（collector 锁存后整局同值，v2 库缺失读 null）；参考判据看两侧首行对手快照是否开局初值，仅 tiebreak。来源：W4A §0/§3/§5。
- **交错序重建 / 无失配候选 / `candidateMismatches`** — 给定第 1 回合起始方（1 bit）与两侧块内时间序，用 `is_fast + opponent_declared_end` 机械唯一确定整局交错顺序；两个候选交错的逐行失配计数（如 `[0,5]`）恰一个为零 ⇒ 唯一确定；判不出唯一解整局跳过不猜。来源：W4A §0/§3；W4B §4.2；todo W4.1。
- **`skipNextTurn` / `continueNextTurn()`（DSL）/ 秘传牌 330004「自由的新风」/ `findReplaceAction`（替换行动）/ 隐式消耗回合** — `skipNextTurn`（game.ts:693）使对手回合被静默消耗，由 DSL `continueNextTurn()` 设置；主要使用者 = 秘传牌 330004（秘传牌必在起手 ⇒ 任何带它的牌组都可能触发），另有鹿野院平藏技能、玛薇卡；`findReplaceAction`（game.ts:716-730）替换行动执行后同样 switchTurn 且不产生样本；这类「一方慢行动后对手回合被静默消耗、同一方连续两次行动」的路径在样本序列里不可观测 ⇒ 含该路径的局不可重建（hongniu-mirror 病理个案见 [编年记录](../records/implemented/process/2026-10-17-attribution-w0-w5-batch-chronicle.md)）。来源：W4A §0/§7/§8；todo W4.1。

### 5.3 backfill 与重采

- **backfill（一次性回填 / `run-backfill-credit-weights.ts`）/ dry-run / `--apply`** — 对已落库旧权重按新公式 UPDATE 重算的批处理；默认 dry-run 只读不碰库，`--apply` 才写（流程 = wal_checkpoint(TRUNCATE) → 整文件备份 → 单事务批量 UPDATE）。来源：W4A 标题/§4.2；todo W4.1。
- **权重重建器（`credit-weight-reconstruct.ts`）** — 纯逻辑的重建 + 公式镜像模块，把整局真实交错序唯一还原为 ordinal 再重算权重。来源：W4A 头部/§4.2。
- **`trusted` / 跳过因由 / `resolution` / `--include-untrusted`** — 局级可信标记：判定不唯一或与模型不符 ⇒ `trusted=false` ⇒ 整局不写（「回填器没有任何猜的分支」）；跳过因由 = `missing-is-fast` / `inconsistent` / `ambiguous` / 结构自检失败；`resolution` 枚举 = `declared-end` / `ambiguous` / `inconsistent` / `structural-issue`；`--include-untrusted` 是显式的不安全旁路，默认关闭。来源：W4A §3/§4.2/§7；W4B §4.1/§4.2。
- **幂等（idempotent）** — 重跑干跑应报 `changed=0`。来源：W4A §4.2/§5。
- **changed / unchanged / skipped（行级读数）** — 回填报告的行级计数符号；`totals.games` = 全库局数，`gamesBackfilled + gamesSkipped` = 本次实际处理局数（`--limit-games` 时小于前者）。来源：W4A §4.2/§4.3。
- **重采（recollect）/「替换 ≠ 修正」/ 草稿库（`pilot.sqlite`）** — 把不可解释的局作废、用同配置新种子重打；新局内容/种子/局面都不同，不代表原数据被修正；正式采集前先 1 局试跑落工作区内草稿库验证（列集合/维度/覆盖/权重去重值四项），避免污染真库。来源：W4B 标题/§0/§2.1/§7。
- **验收判据（ground truth / `exact-match`）** — 回填正确性的验收形态：对现采修复后 collector 库回填应为 no-op 且逐行相等；对 legacy 化小库/整库 apply 后须与 ground truth 逐行相等（exact-match games/rows）。来源：W4A §5；W4B §4.1。
- **文件备份链 / 库完整性检查** — `samples.sqlite.backup-<yyyyMMdd-HHmmss>`（backfill 前 / pre-recollect / pre-delete 三个回滚点）；每次备份前先 `wal_checkpoint(TRUNCATE)` + `PRAGMA integrity_check=ok`。来源：W4A §4.2；W4B §3.1/§7。
- **单事务 DELETE / `legacyRowsRemaining = 0` / pre-delete 证据（sha256）** — 重采后清理旧行：BEGIN/COMMIT 一条 `DELETE ... WHERE game_id IN (...)`，以 `legacyRowsRemaining = 0` 为闭合判据；pre-delete 证据 = 行计数 + id 区间 + 逐行 `id|gameId|player|weight` 拼接的 sha256 摘要。来源：W4B §3.2。
- **探针（`inspect-data-lake-weights.ts`）/ 报告 schema（`w41_credit_weight_probe.v1` / `w41_credit_weight_backfill.v1`）** — 只读探针：库规模、旧公式匹配率、side-blocked 比例、可重建性、逐 resolution 计数、逐行相等率；报告为纯 JSON schema 名。来源：W4A §4.1/§9/§10；W4B §5。

### 5.4 数据湖设施

- **data-lake / `DataLake` / `credit-weight-lake.ts`** — 样本库唯一 IO 层（构造只跑 4 条「列已存在则吞异常」的 ALTER TABLE 迁移，对既有库 no-op）；`credit-weight-lake.ts` 为只读/读写访问层。来源：W4A 头部/§8；W4B §1.2。
- **`SelfPlayCollector` / `self-play-collector.ts`** — self-play 采集器（`collect({ dbPath })`），持有 credit decay 公式与 gameId 生成逻辑；位于 `learning/self-play/`。来源：W4A 头部；W4B §1.1/§1.2；todo W4.1。
- **matchup / benchmark 套件（`benchmark.v30-kpib.json`）/ `gamesMultiplier` / gameId 形态** — 基准套件 8 个 mirror matchup × 80 局，`gamesMultiplier 1.25 × 80 = 每 matchup 100 局`；gameId = `` `${matchup.id}-${i+1}-${randomUUID()}` ``（序号跨批可重叠、UUID 保证全名唯一），消费必须按完整 game_id 分组。来源：W4B §0/§1.1/§7。
- **mirror matchup / `hongniu-mirror`（红牛镜像）** — 双方牌表逐字节相同的对局（deck0 == deck1 == 红牛码）。来源：W4B §0/§1.1；W4A §7。
- **`features` / `features_ext`（特征维度 84/87）/ `featureExtension` / `source`（`self_play` / `replay`）** — 样本特征列；fingerprint 产物（`entity-fingerprints.generated.json`）缺失时 fingerprint 维置零、维度固定 87；`source` 为样本来源枚举。来源：W4B §2.1/§4.1/§7；W4A §10。
- **`next_state_observation`（列）** — `data-lake.ts` 中的预留列（当前从未写入，恒 NULL）；todo 记载其「SQLite 持久化列 + 有意预留」，删除属 schema 迁移需授权。来源：W4B §2.1:69；todo W4.4；data-lake.ts:85。
